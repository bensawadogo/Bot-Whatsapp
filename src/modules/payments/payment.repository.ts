/**
 * AfriBot — repository des paiements (table `payments`).
 *
 * SEUL point d'accès à `prisma.payment` pour le module paiements
 * (findPendingByOrder, markSuccessIfPending…). Façade publique : payment.service.ts.
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { shortRef } from '../../shared/format';
import type { Order } from '../orders/order.types';
import { PaymentProvider, PaymentStatus, type PaymentRecord } from './payment.types';

export function redactId(id: string): string {
  if (id.length <= 6) return id;
  return `${id.slice(0, 4)}...${id.slice(-2)}`;
}

// ---------------------------------------------------------------------------
// Persistance (Prisma — table Payment) — repository du module paiements
// ---------------------------------------------------------------------------

interface CreatePaymentInput {
  orderId: string;
  provider: PaymentProvider;
  transactionId: string;
  amount: number;
  currency: string;
  status: PaymentStatus;
}

interface PaymentRow {
  id: string;
  orderId: string;
  provider: string;
  transactionId: string;
  amount: number;
  currency: string;
  status: string;
}

function toRecord(row: PaymentRow): PaymentRecord {
  return {
    id: row.id,
    orderId: row.orderId,
    provider: row.provider as PaymentProvider,
    transactionId: row.transactionId,
    amount: row.amount,
    currency: row.currency,
    status: row.status as PaymentStatus,
  };
}

/** Persiste un enregistrement de paiement (table `payments`). */
export async function createPaymentRecord(input: CreatePaymentInput): Promise<PaymentRecord> {
  const record = await prisma.payment.create({
    data: {
      orderId: input.orderId,
      provider: input.provider,
      transactionId: input.transactionId,
      amount: input.amount,
      currency: input.currency,
      status: input.status,
    },
  });
  return toRecord(record);
}

/** Met à jour le statut d'un paiement (SUCCESS / FAILED / REFUNDED). */
export async function updatePaymentStatus(
  transactionId: string,
  status: PaymentStatus,
): Promise<void> {
  await prisma.payment.updateMany({
    where: { transactionId },
    data: { status },
  });
  logger.info(`Paiement ${redactId(transactionId)} → ${status}`);
}

/** Paiement par identifiant de transaction fournisseur (null si inconnu). */
export async function findPaymentByTransactionId(
  transactionId: string,
): Promise<PaymentRecord | null> {
  const row = await prisma.payment.findUnique({ where: { transactionId } });
  return row ? toRecord(row) : null;
}

/** Dernier paiement PENDING d'une commande (optionnellement d'un fournisseur). */
export async function findPendingByOrder(
  orderId: string,
  provider?: PaymentProvider,
): Promise<PaymentRecord | null> {
  const row = await prisma.payment.findFirst({
    where: { orderId, status: PaymentStatus.PENDING, ...(provider && { provider }) },
    orderBy: { createdAt: 'desc' },
  });
  return row ? toRecord(row) : null;
}

/** Vrai si la commande a déjà un paiement encaissé (SUCCESS). */
export async function hasSuccessfulPayment(orderId: string): Promise<boolean> {
  const count = await prisma.payment.count({
    where: { orderId, status: PaymentStatus.SUCCESS },
  });
  return count > 0;
}

/**
 * Dernier paiement encaissé (SUCCESS) d'une commande, avec sa date
 * d'encaissement (dernière mise à jour) — reçu PDF du dashboard.
 */
export async function findSuccessfulPaymentForOrder(
  orderId: string,
): Promise<(PaymentRecord & { paidAt: Date }) | null> {
  const row = await prisma.payment.findFirst({
    where: { orderId, status: PaymentStatus.SUCCESS },
    orderBy: { updatedAt: 'desc' },
  });
  return row ? { ...toRecord(row), paidAt: row.updatedAt } : null;
}

/**
 * Compare-and-set PENDING → SUCCESS. Retourne false si le paiement n'était
 * plus PENDING (webhook rejoué, double VALIDER…) : l'appelant ne doit alors
 * RIEN faire (pas de second reçu).
 */
export async function markSuccessIfPending(transactionId: string): Promise<boolean> {
  const { count } = await prisma.payment.updateMany({
    where: { transactionId, status: PaymentStatus.PENDING },
    data: { status: PaymentStatus.SUCCESS },
  });
  if (count === 1) logger.info(`Paiement ${redactId(transactionId)} → SUCCESS`);
  return count === 1;
}

/** Compare-and-set PENDING → FAILED (REFUSER du commerçant). */
export async function markFailedIfPending(transactionId: string): Promise<boolean> {
  const { count } = await prisma.payment.updateMany({
    where: { transactionId, status: PaymentStatus.PENDING },
    data: { status: PaymentStatus.FAILED },
  });
  if (count === 1) logger.info(`Paiement ${redactId(transactionId)} → FAILED`);
  return count === 1;
}

/**
 * Passe en FAILED les paiements PENDING d'une commande (« relancer » : un
 * seul paiement actif à la fois). `keepProvider` épargne ce fournisseur.
 */
export async function failPendingForOrder(
  orderId: string,
  keepProvider?: PaymentProvider,
): Promise<number> {
  const { count } = await prisma.payment.updateMany({
    where: {
      orderId,
      status: PaymentStatus.PENDING,
      ...(keepProvider && { provider: { not: keepProvider } }),
    },
    data: { status: PaymentStatus.FAILED },
  });
  if (count > 0) logger.info(`Commande ${shortRef(orderId)} : ${count} paiement(s) PENDING → FAILED`);
  return count;
}

/** Enregistre des métadonnées libres (JSON) sur un paiement. */
export async function setPaymentMetadata(
  paymentId: string,
  metadata: Record<string, unknown>,
): Promise<void> {
  await prisma.payment.update({
    where: { id: paymentId },
    data: { metadata: JSON.stringify(metadata) },
  });
}

/**
 * MODE B — garantit un Payment PENDING provider DIRECT pour la commande
 * (idempotent : réutilise le PENDING DIRECT existant). Sans lui, le code de
 * transaction du client ne peut pas être rattaché et VALIDER est impossible.
 */
export async function ensureDirectPayment(order: Order): Promise<PaymentRecord> {
  // Lecture + création sous VERROU DE LIGNE de la commande : deux messages
  // simultanés du client (double envoi du code) se sérialisent et le second
  // retrouve le PENDING créé par le premier. Sans verrou (« find puis create »),
  // détecté sur un vrai PostgreSQL : doublons de PENDING, ou violation de
  // l'unicité du transactionId si les deux tombent dans la même milliseconde.
  return prisma.$transaction(async (tx) => {
    await tx.order.updateMany({ where: { id: order.id }, data: { updatedAt: new Date() } });
    const existing = await tx.payment.findFirst({
      where: { orderId: order.id, status: PaymentStatus.PENDING, provider: PaymentProvider.DIRECT },
      orderBy: { createdAt: 'desc' },
    });
    if (existing) return toRecord(existing);
    const created = await tx.payment.create({
      data: {
        orderId: order.id,
        provider: PaymentProvider.DIRECT,
        transactionId: `DIRECT-${order.id}-${Date.now()}`,
        amount: order.total,
        currency: 'XOF',
        status: PaymentStatus.PENDING,
      },
    });
    return toRecord(created);
  });
}

/**
 * Enregistre le paiement COD (Cash On Delivery) lors de la livraison.
 * Appelé par DeliveryModule.confirmDelivery().
 */
export async function settleCODPayment(
  deliveryId: string,
  orderId: string,
  amount: number,
): Promise<void> {
  const transactionId = `COD-${deliveryId}`;
  try {
    await createPaymentRecord({
      orderId,
      provider: PaymentProvider.DIRECT,
      transactionId,
      amount: Math.round(amount),
      currency: 'XOF',
      status: PaymentStatus.SUCCESS,
    });
  } catch (err) {
    // Déjà enregistré (rejeu du message « LIVRÉ ») → on resynchronise le statut
    logger.warn(`Paiement COD ${deliveryId} déjà enregistré : ${String(err)}`);
    await updatePaymentStatus(transactionId, PaymentStatus.SUCCESS);
  }
  await prisma.order.update({
    where: { id: orderId },
    data: { status: 'PAID' },
  });
  logger.info(`Paiement COD ${deliveryId} réglé (commande ${shortRef(orderId)})`);
}
