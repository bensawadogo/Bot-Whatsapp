/**
 * AfriBot — service commandes (persistance PostgreSQL via Prisma).
 *
 * La création de commande est transactionnelle : contrôle de stock,
 * création de la commande + lignes, décrément du stock — tout réussit ou
 * tout est annulé (rollback Prisma automatique en cas de throw).
 */
import { prisma } from '../../config/database';
import type { OrderStatus as PrismaOrderStatus, PaymentMethod as PrismaPaymentMethod } from '@prisma/client';

import { logger } from '../../config/logger';
import { redactPhone } from '../../shared/phone';
import type { CreateOrderDto, Order, OrderItem, OrderStatus } from './order.types';
import { PaymentMethod } from './order.types';

/**
 * Mappe l'enum métier vers l'enum Prisma (mêmes valeurs, types distincts).
 */
function toPrismaPaymentMethod(method: PaymentMethod): PrismaPaymentMethod {
  return (method === PaymentMethod.COD ? 'COD' : 'MOBILE_MONEY') as PrismaPaymentMethod;
}

function toTsOrderStatus(status: string): OrderStatus {
  return status as OrderStatus;
}

/** Mappe une commande Prisma (avec lignes) vers le type métier Order. */
function toOrder(row: {
  id: string;
  phoneNumber: string;
  total: number;
  status: string;
  paymentMethod: string;
  address: string;
  createdAt: Date;
  items: { productId: string; quantity: number; unitPrice: number }[];
}): Order {
  const items: OrderItem[] = row.items.map((item) => ({
    productId: item.productId,
    quantity: item.quantity,
    unitPrice: item.unitPrice,
  }));
  return {
    id: row.id,
    phoneNumber: row.phoneNumber,
    items,
    total: row.total,
    status: toTsOrderStatus(row.status),
    paymentMethod: row.paymentMethod as PaymentMethod,
    address: row.address,
    createdAt: row.createdAt,
  };
}

/** Erreur métier : stock insuffisant pour un produit. */
export class InsufficientStockError extends Error {
  constructor(productName: string, requested: number, available: number) {
    super(`Stock insuffisant pour "${productName}" : ${requested} demandé(s), ${available} disponible(s)`);
    this.name = 'InsufficientStockError';
  }
}

/** Erreur métier : commande introuvable. */
export class OrderNotFoundError extends Error {
  constructor(orderId: string) {
    super(`Commande introuvable : ${orderId}`);
    this.name = 'OrderNotFoundError';
  }
}

/** Erreur métier : données de commande invalides (quantité, panier vide...). */
export class InvalidOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidOrderError';
  }
}

/** Refuse un panier vide ou une quantité non entière / <= 0. */
function assertValidItems(items: CreateOrderDto['items']): void {
  if (items.length === 0) throw new InvalidOrderError('Commande sans article');
  for (const item of items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new InvalidOrderError(`Quantité invalide pour ${item.productId} : ${String(item.quantity)}`);
    }
  }
}

/**
 * Crée une commande (statut initial PENDING) et la persiste.
 * Transaction : vérification de stock + création + décrément du stock.
 * Le prix unitaire et le total sont TOUJOURS recalculés depuis `Product.price`
 * (le `unitPrice` éventuellement fourni par l'appelant est ignoré).
 */
export async function createOrder(data: CreateOrderDto): Promise<Order> {
  assertValidItems(data.items);
  return prisma.$transaction(async (tx) => {
    // 1. Produits en une requête — source de vérité des prix
    const productIds = data.items.map((item) => item.productId);
    const products = await tx.product.findMany({ where: { id: { in: productIds } } });
    const byId = new Map(products.map((product) => [product.id, product]));

    const lines = data.items.map((item) => {
      const product = byId.get(item.productId);
      if (!product) {
        throw new Error(`Produit introuvable : ${item.productId}`);
      }
      return { productId: item.productId, quantity: item.quantity, unitPrice: product.price };
    });

    // 2. Création de la commande + lignes + décrément du stock (atomique)
    const total = lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0);
    const created = await tx.order.create({
      data: {
        phoneNumber: data.phoneNumber,
        total,
        status: 'PENDING',
        paymentMethod: toPrismaPaymentMethod(data.paymentMethod),
        address: data.address,
        items: { create: lines },
      },
      include: { items: true },
    });

    for (const item of lines) {
      const product = byId.get(item.productId);
      const result = await tx.product.updateMany({
        where: { id: item.productId, stock: { gte: item.quantity } },
        data: { stock: { decrement: item.quantity } },
      });
      if (result.count === 0) {
        const refreshed = await tx.product.findUnique({ where: { id: item.productId }, select: { stock: true } });
        throw new InsufficientStockError(product?.name ?? item.productId, item.quantity, refreshed?.stock ?? 0);
      }
    }

    logger.info(
      `Commande ${created.id} créée (${total} FCFA, ${data.paymentMethod}) pour ${redactPhone(data.phoneNumber)}`,
    );
    return toOrder(created);
  });
}

/** Retourne une commande par son identifiant, ou null si introuvée. */
export async function getOrderById(id: string): Promise<Order | null> {
  const row = await prisma.order.findUnique({ where: { id }, include: { items: true } });
  return row ? toOrder(row) : null;
}

/**
 * Machine d'états des commandes : transitions autorisées (source unique).
 * DELIVERED et CANCELLED sont terminaux. PAID → CONFIRMED est interdit
 * (un paiement encaissé ne régresse pas).
 */
export const ALLOWED_TRANSITIONS: Readonly<Record<OrderStatus, readonly OrderStatus[]>> = {
  PENDING: ['CONFIRMED', 'PAID', 'CANCELLED'] as OrderStatus[],
  CONFIRMED: ['PAID', 'DELIVERED', 'CANCELLED'] as OrderStatus[],
  PAID: ['DELIVERED', 'CANCELLED'] as OrderStatus[],
  DELIVERED: [] as OrderStatus[],
  CANCELLED: [] as OrderStatus[],
};

/** Vrai si la transition `from → to` est autorisée (ou idempotente). */
export function canTransition(from: OrderStatus, to: OrderStatus): boolean {
  return from === to || ALLOWED_TRANSITIONS[from].includes(to);
}

/** Erreur métier : transition de statut interdite (ex. CANCELLED → PAID). */
export class OrderTransitionError extends Error {
  constructor(orderId: string, from: OrderStatus, to: OrderStatus) {
    super(`Transition interdite pour la commande ${orderId} : ${from} → ${to}`);
    this.name = 'OrderTransitionError';
  }
}

/** Statuts depuis lesquels `to` est atteignable (hors idempotence). */
function sourcesOf(to: OrderStatus): OrderStatus[] {
  return (Object.keys(ALLOWED_TRANSITIONS) as OrderStatus[]).filter((from) =>
    ALLOWED_TRANSITIONS[from].includes(to),
  );
}

/**
 * Transition ATOMIQUE (compare-and-set) : ne passe à `to` que si le statut
 * courant est dans `from` (par défaut : toutes les sources autorisées par la
 * machine d'états). Retourne true si la commande a effectivement changé.
 * À utiliser pour tout chemin concurrent (webhooks, double clic, VALIDER).
 */
export async function transitionOrderStatus(
  id: string,
  to: OrderStatus,
  from: readonly OrderStatus[] = sourcesOf(to),
): Promise<boolean> {
  const allowedFrom = from.filter((f) => ALLOWED_TRANSITIONS[f].includes(to));
  if (allowedFrom.length === 0) return false;
  const result = await prisma.order.updateMany({
    where: { id, status: { in: allowedFrom as PrismaOrderStatus[] } },
    data: { status: to as PrismaOrderStatus },
  });
  if (result.count === 1) logger.info(`Commande ${id} → ${to}`);
  return result.count === 1;
}

/**
 * Met à jour le statut d'une commande en respectant la machine d'états.
 * @throws OrderNotFoundError si la commande n'existe pas
 * @throws OrderTransitionError si la transition est interdite
 */
export async function updateOrderStatus(id: string, status: OrderStatus): Promise<void> {
  const existing = await prisma.order.findUnique({ where: { id }, select: { status: true } });
  if (!existing) throw new OrderNotFoundError(id);
  const current = toTsOrderStatus(existing.status);
  if (current === status) return;
  if (!canTransition(current, status)) throw new OrderTransitionError(id, current, status);
  const changed = await transitionOrderStatus(id, status, [current]);
  if (!changed) {
    // Le statut a changé entre la lecture et l'écriture (course) → on relit.
    const now = await prisma.order.findUnique({ where: { id }, select: { status: true } });
    throw new OrderTransitionError(id, toTsOrderStatus(now?.status ?? current), status);
  }
}

/**
 * Annule une commande NON encaissée (PENDING ou CONFIRMED) et restaure le
 * stock de chaque ligne, dans une seule transaction. Idempotent : retourne
 * false si la commande était déjà annulée, payée, livrée ou introuvable.
 * (Une commande PAID passe par refund.service, jamais par ici.)
 */
export async function cancelOrderAndRestock(
  id: string,
  from: readonly OrderStatus[] = ['PENDING', 'CONFIRMED'] as OrderStatus[],
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const result = await tx.order.updateMany({
      where: { id, status: { in: from as PrismaOrderStatus[] } },
      data: { status: 'CANCELLED' },
    });
    if (result.count === 0) return false;
    const items = await tx.orderItem.findMany({ where: { orderId: id } });
    for (const item of items) {
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }
    logger.info(`Commande ${id} annulée — stock restauré (${items.length} ligne(s))`);
    return true;
  });
}

/** Résultat paginé pour l'API REST du dashboard. */
export interface PaginatedOrders {
  orders: Order[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

/**
 * Liste paginée des commandes (dashboard), filtres optionnels statut + numéro.
 * Tri décroissant par date de création (les plus récentes d'abord).
 */
export async function listOrders(options: {
  status?: OrderStatus | undefined;
  phoneNumber?: string | undefined;
  page?: number | undefined;
  limit?: number | undefined;
}): Promise<PaginatedOrders> {
  const page = Math.max(1, Math.floor(options.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 20)));

  const where = {
    ...(options.status && { status: options.status as PrismaOrderStatus }),
    ...(options.phoneNumber && { phoneNumber: options.phoneNumber }),
  };

  const [rows, total] = await Promise.all([
    prisma.order.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      include: { items: true },
    }),
    prisma.order.count({ where }),
  ]);

  return {
    orders: rows.map(toOrder),
    total,
    page,
    limit,
    totalPages: Math.ceil(total / limit),
  };
}

/**
 * Résolve une commande par référence COURTE (8 premiers caractères de l'id).
 * Utilisée quand un humain tape « VALIDER 1a2b3c4d » ou « LIVRÉ 1a2b3c4d »
 * (une référence complète de 25 caractères est impraticable sur WhatsApp).
 *
 * Garde-fou anti-collision : un préfixe trop court ou ambigu (plusieurs
 * commandes commencent par le même préfixe) renvoie null — on ne devine pas.
 */
export async function findOrderByIdPrefix(prefix: string): Promise<Order | null> {
  const ref = prefix.trim().toLowerCase();
  if (ref.length < 8) return null;

  const matches = await prisma.order.findMany({
    where: { id: { startsWith: ref } },
    orderBy: { createdAt: 'desc' },
    include: { items: true },
    take: 2, // enough to detect ambiguity without loading the whole table
  });

  if (matches.length === 0) return null;
  if (matches.length > 1) return null; // ambiguous prefix → refuse to guess
  return toOrder(matches[0]);
}
