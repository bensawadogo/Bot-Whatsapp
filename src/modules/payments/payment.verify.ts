/**
 * AfriBot — vérification anti-fraude des paiements.
 *
 * On ne fait JAMAIS confiance au webhook fournisseur seul : statut ET montant
 * sont re-demandés à l'API du fournisseur avant toute mise à jour en base.
 * Façade publique : payment.service.ts.
 */
import axios from 'axios';
import { FedaPay, Transaction } from 'fedapay';

import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { redactId } from './payment.repository';
import { PaymentProvider } from './payment.types';

// ---------------------------------------------------------------------------
// Vérification anti-fraude
// ---------------------------------------------------------------------------

/** Résultat de la re-vérification auprès du fournisseur. */
export interface ProviderVerification {
  /** true uniquement si le fournisseur confirme un paiement ENCAISSÉ. */
  ok: boolean;
  /** Statut brut renvoyé par le fournisseur (pour les logs). */
  status: string;
  /** Montant confirmé par le fournisseur (FCFA entier), null si inconnu. */
  amount: number | null;
}

const NOT_VERIFIED: ProviderVerification = { ok: false, status: 'UNKNOWN', amount: null };

/** Convertit un montant fournisseur (string/number) en entier FCFA, sinon null. */
function toAmount(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : null;
}

/**
 * Vérifie le statut réel d'un paiement auprès du fournisseur (anti-fraude webhook).
 * On ne fait JAMAIS confiance au webhook seul : statut ET montant viennent
 * de l'API du fournisseur. Le montant du webhook n'est jamais utilisé.
 */
export async function verifyPayment(
  transactionId: string,
  provider: PaymentProvider,
): Promise<ProviderVerification> {
  switch (provider) {
    case PaymentProvider.CINETPAY:
      return verifyCinetPay(transactionId);
    case PaymentProvider.FEDAPAY:
      return verifyFedaPay(transactionId);
    case PaymentProvider.PAWAPAY:
      return verifyPawaPay(transactionId);
    default:
      // DIRECT (MODE B) : validé manuellement par le commerçant, jamais par webhook
      return NOT_VERIFIED;
  }
}

/** Vérifie un paiement CinetPay via l'endpoint /payment/check (seul ACCEPTED est payé). */
async function verifyCinetPay(transactionId: string): Promise<ProviderVerification> {
  const cp = config.payment.cinetpay;
  if (!cp.siteId || !cp.apiKey) {
    throw new Error('Configuration CinetPay incomplète pour la vérification');
  }

  try {
    const response = await axios.post<{
      code: string;
      data?: { status?: string; amount?: string | number };
    }>(
      `${cp.baseUrl}/payment/check`,
      { apikey: cp.apiKey, site_id: cp.siteId, transaction_id: transactionId },
      { timeout: 10_000 },
    );

    const status = response.data.data?.status?.toUpperCase() ?? '';
    return {
      ok: response.data.code === '00' && status === 'ACCEPTED',
      status,
      amount: toAmount(response.data.data?.amount),
    };
  } catch (err) {
    logger.error(`Vérification CinetPay ${redactId(transactionId)} échouée : ${String(err)}`);
    return NOT_VERIFIED;
  }
}

/** Vérifie un paiement FedaPay via Transaction.retrieve() (approved / transferred). */
async function verifyFedaPay(transactionId: string): Promise<ProviderVerification> {
  const fp = config.payment.fedapay;
  if (!fp.secretKey) {
    throw new Error('Configuration FedaPay incomplète pour la vérification');
  }

  FedaPay.setApiKey(fp.secretKey);
  FedaPay.setEnvironment(fp.environment);

  try {
    const tx = (await Transaction.retrieve(transactionId)) as {
      status?: string;
      amount?: number | string;
    };
    const status = tx.status?.toLowerCase() ?? '';
    // « refunded » n'est PAS un paiement valide (l'argent est reparti)
    return {
      ok: ['approved', 'transferred'].includes(status),
      status,
      amount: toAmount(tx.amount),
    };
  } catch (err) {
    logger.error(`Vérification FedaPay ${redactId(transactionId)} échouée : ${String(err)}`);
    return NOT_VERIFIED;
  }
}

/** Dépôt PawaPay tel que renvoyé par GET /deposits/{id} (champs utilisés). */
interface PawaPayDepositStatus {
  depositId?: string;
  status?: string;
  requestedAmount?: string;
  depositedAmount?: string;
  amount?: string;
}

/** Vérifie un dépôt PawaPay via GET /deposits/{depositId} (seul COMPLETED est payé). */
async function verifyPawaPay(depositId: string): Promise<ProviderVerification> {
  const pp = config.payment.pawapay;
  if (!pp.apiToken) {
    throw new Error('Configuration PawaPay incomplète pour la vérification');
  }

  try {
    const response = await axios.get<
      PawaPayDepositStatus[] | { status?: string; data?: PawaPayDepositStatus }
    >(`${pp.baseUrl}/deposits/${encodeURIComponent(depositId)}`, {
      headers: { Authorization: `Bearer ${pp.apiToken}` },
      timeout: 10_000,
    });
    // v1 : tableau de dépôts ; v2 : { status: 'FOUND', data: {...} }
    const body = response.data;
    const deposit: PawaPayDepositStatus | undefined = Array.isArray(body) ? body[0] : body.data;
    const status = deposit?.status?.toUpperCase() ?? '';
    return {
      ok: status === 'COMPLETED',
      status,
      amount: toAmount(deposit?.depositedAmount ?? deposit?.requestedAmount ?? deposit?.amount),
    };
  } catch (err) {
    logger.error(`Vérification PawaPay ${redactId(depositId)} échouée : ${String(err)}`);
    return NOT_VERIFIED;
  }
}
