/**
 * AfriBot — service remboursements (Phase 2).
 *
 * Réalités fournisseurs (constaté sur les SDK/API installés) :
 * - CinetPay (checkout v2) : pas d'endpoint public de remboursement —
 *   l'opération se fait depuis le back-office marchand.
 * - FedaPay (SDK 1.x) : `Transaction` n'expose pas de méthode refund.
 *
 * Le remboursement est donc un processus à DEUX étapes :
 *   1. ICI (automatique) : on marque le paiement REFUNDED + la commande
 *      CANCELLED en base, on remet les produits en stock et on prévient
 *      le client.
 *   2. Côté marchand (manuel) : valider le remboursement dans le back-office
 *      du fournisseur avec l'identifiant de transaction fourni.
 *
 * Toutes les lectures/écritures se font dans une transaction Prisma
 * interactive (all-or-nothing, compare-and-set anti double remboursement).
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { OrderStatus } from '../orders/order.types';
import { PaymentProvider, PaymentStatus } from './payment.types';

export interface RefundResult {
  orderId: string;
  transactionId: string;
  provider: PaymentProvider;
  /** Montant remboursé (FCFA). */
  amount: number;
  /** Lignes remises en stock [{ productId, quantity }]. */
  restocked: { productId: string; quantity: number }[];
}

/** Erreur métier de remboursement (message affichable au dashboard). */
export class RefundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RefundError';
  }
}

/** Commande inconnue : sous-classe de RefundError (404 côté API, 409 pour les autres cas). */
export class RefundNotFoundError extends RefundError {
  constructor(orderId: string) {
    super(`Commande ${orderId} introuvable`);
    this.name = 'RefundNotFoundError';
  }
}

/**
 * Rembourse une commande : paiement REFUNDED + commande CANCELLED + restock.
 * Idempotent et sûr en concurrence : l'annulation est un compare-and-set
 * (`updateMany` where status ≠ CANCELLED) DANS la transaction interactive —
 * deux remboursements simultanés ne peuvent pas restocker deux fois.
 */
export async function refundOrder(orderId: string): Promise<RefundResult> {
  return prisma.$transaction(async tx => {
    const order = await tx.order.findUnique({
      where: { id: orderId },
      include: { items: true, payments: true },
    });

    if (!order) {
      throw new RefundNotFoundError(orderId);
    }
    if (order.status === 'CANCELLED') {
      throw new RefundError('Commande déjà annulée — rien à rembourser');
    }

    const paidPayment = order.payments.find(p => p.status === PaymentStatus.SUCCESS);
    if (!paidPayment) {
      throw new RefundError(
        'Aucun paiement SUCCESS rattaché à cette commande (COD : rembourser hors système)',
      );
    }

    // 1. Commande annulée — compare-and-set (verrou anti double remboursement)
    const cancelled = await tx.order.updateMany({
      where: { id: order.id, status: { not: 'CANCELLED' } },
      data: { status: 'CANCELLED' },
    });
    if (cancelled.count !== 1) {
      throw new RefundError('Commande déjà annulée — rien à rembourser');
    }

    // 2. Paiement SUCCESS → REFUNDED (compare-and-set également)
    const refunded = await tx.payment.updateMany({
      where: { id: paidPayment.id, status: PaymentStatus.SUCCESS },
      data: { status: PaymentStatus.REFUNDED },
    });
    if (refunded.count !== 1) {
      throw new RefundError('Paiement déjà remboursé');
    }

    // 3. Restock des produits (increment atomique par ligne)
    const restocked = order.items.map(item => ({
      productId: item.productId,
      quantity: item.quantity,
    }));
    for (const item of restocked) {
      await tx.product.update({
        where: { id: item.productId },
        data: { stock: { increment: item.quantity } },
      });
    }

    // Étape fournisseur (manuelle) : consignée pour le marchand.
    logger.warn(
      `[refund] Commande ${order.id} remboursée en base (${paidPayment.amount} XOF). ` +
        `Action marchand : valider le remboursement ${paidPayment.provider} pour la transaction ` +
        `${paidPayment.transactionId} dans le back-office.`,
    );

    return {
      orderId: order.id,
      transactionId: paidPayment.transactionId,
      provider: paidPayment.provider as PaymentProvider,
      amount: paidPayment.amount,
      restocked,
    };
  });
}

/** Vérifie si une commande est remboursable (paiement SUCCESS, non annulée). */
export async function isRefundable(orderId: string): Promise<boolean> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { payments: true },
  });
  if (!order || order.status === OrderStatus.CANCELLED) return false;
  return order.payments.some((p) => p.status === PaymentStatus.SUCCESS);
}