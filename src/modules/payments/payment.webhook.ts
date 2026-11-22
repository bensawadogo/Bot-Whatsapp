/**
 * AfriBot — validation (zod) des webhooks de paiement entrants.
 *
 * Un schéma par fournisseur. Un payload qui ne correspond à aucun schéma
 * est ignoré (le contrôleur répond 200 pour éviter les retries, et log).
 * Le payload ne sert QU'À identifier la transaction : statut et montant
 * sont toujours re-vérifiés auprès du fournisseur (verifyPayment).
 */
import { z } from 'zod';

import { config } from '../../config/env';
import { PaymentProvider, type ParsedPaymentWebhook } from './payment.types';

const idSchema = z.union([z.string().min(1).max(128), z.number().int().nonnegative()]);

/** CinetPay : notification form-urlencoded `cpm_*`. */
export const cinetPayWebhookSchema = z
  .object({
    cpm_trans_id: z.string().min(1).max(128),
    cpm_site_id: z.string().max(64).optional(),
    cpm_trans_status: z.string().max(64).optional(),
    cpm_amount: z.union([z.string(), z.number()]).optional(),
  })
  .passthrough();

/** PawaPay : callback de dépôt (depositId = UUID v4). */
export const pawaPayWebhookSchema = z
  .object({
    depositId: z.string().uuid(),
    status: z.string().max(64).optional(),
  })
  .passthrough();

const fedaPayTransactionSchema = z.object({ id: idSchema, status: z.string().optional() }).passthrough();

/** FedaPay : événement `transaction.*` (formats `name/entity` et `event/data`). */
export const fedaPayWebhookSchema = z
  .object({
    name: z.string().max(128).optional(),
    event: z.string().max(128).optional(),
    entity: fedaPayTransactionSchema.optional(),
    data: fedaPayTransactionSchema.optional(),
  })
  .passthrough()
  .refine(p => (p.event ?? p.name ?? '').startsWith('transaction.'), {
    message: 'événement FedaPay transaction.* attendu',
  })
  .refine(p => p.entity !== undefined || p.data !== undefined, {
    message: 'transaction FedaPay manquante',
  });

/**
 * Identifie le fournisseur et la transaction d'un webhook de paiement.
 * @returns null si le payload ne correspond à aucun fournisseur connu.
 */
export function parsePaymentWebhook(body: unknown): ParsedPaymentWebhook | null {
  const cp = cinetPayWebhookSchema.safeParse(body);
  if (cp.success) {
    // Site CinetPay différent du nôtre → notification qui ne nous concerne pas
    const siteId = config.payment.cinetpay.siteId;
    if (cp.data.cpm_site_id && siteId && cp.data.cpm_site_id !== siteId) return null;
    return {
      provider: PaymentProvider.CINETPAY,
      transactionId: cp.data.cpm_trans_id,
      reportedStatus: cp.data.cpm_trans_status ?? '',
    };
  }

  const pp = pawaPayWebhookSchema.safeParse(body);
  if (pp.success) {
    return {
      provider: PaymentProvider.PAWAPAY,
      transactionId: pp.data.depositId,
      reportedStatus: pp.data.status ?? '',
    };
  }

  const fp = fedaPayWebhookSchema.safeParse(body);
  if (fp.success) {
    const tx = fp.data.entity ?? fp.data.data;
    if (!tx) return null;
    return {
      provider: PaymentProvider.FEDAPAY,
      transactionId: String(tx.id),
      reportedStatus: fp.data.event ?? fp.data.name ?? '',
    };
  }

  return null;
}
