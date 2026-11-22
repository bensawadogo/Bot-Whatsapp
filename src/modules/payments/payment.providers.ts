/**
 * AfriBot — création des paiements chez les fournisseurs.
 *
 * - CinetPay : appels HTTP directs axios vers l'API checkout v2
 *   (https://api-checkout.cinetpay.com/v2) — le SDK npm officiel n'existe pas
 *   (404 sur le registre, documenté dans docs/CONFIGURATION.md).
 * - FedaPay : SDK officiel `fedapay` (à initialiser via FedaPay.setApiKey).
 * - PawaPay : appels HTTP directs (POST /deposits).
 *
 * Chaque création persiste un paiement PENDING avant de renvoyer le lien.
 * Façade publique : payment.service.ts.
 */
import axios from 'axios';
import { v4 as uuidv4 } from 'uuid';
import { FedaPay, Transaction } from 'fedapay';

import { config } from '../../config/env';
import { formatPrice, shortRef } from '../../shared/format';
import type { Order } from '../orders/order.types';
import { createPaymentRecord } from './payment.repository';
import { PaymentProvider, PaymentStatus } from './payment.types';
import type { CinetPayTransactionResponse } from './payment.types';

/**
 * Crée un lien de paiement CinetPay pour une commande.
 * Retourne l'URL de paiement + l'identifiant de transaction (référence).
 * Persisté en tant que PaymentRecord PENDING avant d'envoyer le lien.
 */
export async function createCinetPayLink(
  order: Order,
): Promise<{ paymentUrl: string; transactionId: string }> {
  const cp = config.payment.cinetpay;
  if (!cp.siteId || !cp.apiKey || !cp.notifyUrl) {
    throw new Error(
      'Configuration CinetPay incomplète : CINETPAY_SITE_ID / API_KEY / NOTIFY_URL requis',
    );
  }

  // transaction_id = référence métier (commande + uuid)
  const transactionId = `${shortRef(order.id)}-${uuidv4().slice(0, 8)}`;

  const payload = {
    apikey: cp.apiKey,
    site_id: cp.siteId,
    transaction_id: transactionId,
    amount: order.total,
    currency: cp.currency,
    description: `Commande #${order.id} — AfriBot`,
    notify_url: cp.notifyUrl,
    return_url: `${config.server.appUrl}/commande/succes`,
    customer_phone_number: order.phoneNumber,
    channels: 'ALL',
    lang: 'fr',
  };

  const response = await axios.post<CinetPayTransactionResponse>(`${cp.baseUrl}/payment`, payload, {
    timeout: 15_000,
  });

  // Code "00" = transaction créée avec succès (voir doc CinetPay v2)
  if (response.data.code !== '00') {
    throw new Error(
      `CinetPay : création refusée (${response.data.code} — ${response.data.message})`,
    );
  }

  // Persistance du paiement en attente (anti-double-paiement)
  await createPaymentRecord({
    orderId: order.id,
    provider: PaymentProvider.CINETPAY,
    transactionId,
    amount: order.total,
    currency: cp.currency,
    status: PaymentStatus.PENDING,
  });

  return { paymentUrl: response.data.data.payment_url, transactionId };
}

/**
 * Crée un lien de paiement FedaPay pour une commande.
 * Utilise le SDK officiel `fedapay` (voir node_modules/fedapay — MIT).
 */
export async function createFedaPayLink(
  order: Order,
): Promise<{ paymentUrl: string; transactionId: string }> {
  const fp = config.payment.fedapay;
  if (!fp.secretKey) {
    throw new Error('Configuration FedaPay incomplète : FEDAPAY_SECRET_KEY requise');
  }

  FedaPay.setApiKey(fp.secretKey);
  FedaPay.setEnvironment(fp.environment);

  // FedaPay génère un token puis une URL de paiement
  const tx = await Transaction.create({
    description: `Commande #${order.id} — AfriBot`,
    amount: order.total,
    currency: 'XOF',
    callback_url: `${config.server.appUrl}/webhook/payment`,
    customer: { phone_number: order.phoneNumber },
  });

  // generateToken() → { token, ... } ; l'URL de paiement utilise ce token
  const tokenObj = await tx.generateToken();
  const token = (tokenObj as { token?: string }).token ?? '';
  if (!token) {
    throw new Error('FedaPay : token de paiement introuvable dans la réponse');
  }

  // URL de paiement FedaPay standard (sandbox/live)
  const baseUrl =
    fp.environment === 'live' ? 'https://fedapay.com' : 'https://sandbox.fedapay.com';
  const paymentUrl = `${baseUrl}/p/checkout/${token}`;
  const transactionId = String((tx as { id?: string | number }).id ?? uuidv4());

  await createPaymentRecord({
    orderId: order.id,
    provider: PaymentProvider.FEDAPAY,
    transactionId,
    amount: order.total,
    currency: 'XOF',
    status: PaymentStatus.PENDING,
  });

  return { paymentUrl, transactionId };
}

// ---------------------------------------------------------------------------
// MODE C — PawaPay (agrégateur) : actif seulement si PAWAPAY_API_TOKEN existe
// ---------------------------------------------------------------------------

/** Réponse de création de dépôt PawaPay (champs utilisés uniquement). */
interface PawaPayDepositResponse {
  depositId?: string;
  /** ACCEPTED | REJECTED | DUPLICATE_IGNORED */
  status?: string;
  /** Lien de paiement hébergé (mode lien). */
  paymentLink?: string;
  /** Code USSD à composer par le client (mode USSD push). */
  ussd?: string;
}

/** MODE C activé ? Token présent dans l'env (repli MODE B sinon). */
export function isPawaPayEnabled(): boolean {
  return Boolean(config.payment.pawapay.apiToken);
}

/**
 * Crée un dépôt PawaPay pour une commande (appel HTTP direct à api.pawapay.io).
 * Retourne les instructions client et persiste le paiement en PENDING
 * (provider PAWAPAY). La confirmation arrive par webhook (verifyPawaPay).
 */
export async function createPawaPayDeposit(
  order: Order,
): Promise<{ instructions: string; depositId: string }> {
  const pp = config.payment.pawapay;
  if (!pp.apiToken) {
    throw new Error('PAWAPAY_API_TOKEN manquant — repli sur le MODE B requis');
  }

  // XOF n'a pas de décimales : montant en unité principale (pas de ×100).
  // depositId : UUID v4 exigé par PawaPay. Numéro international SANS « + ».
  const depositId = uuidv4();
  const phone = order.phoneNumber.replace(/\D/g, '');

  const response = await axios.post<PawaPayDepositResponse>(
    `${pp.baseUrl}/deposits`,
    {
      depositId,
      amount: String(Math.round(order.total)),
      currency: 'XOF',
      payer: { type: 'MMO', accountNo: phone },
      customerReference: order.id,
      description: `Commande #${shortRef(order.id)}`,
    },
    {
      headers: {
        Authorization: `Bearer ${pp.apiToken}`,
        'Content-Type': 'application/json',
      },
      timeout: 15_000,
    },
  );

  const status = response.data.status?.toUpperCase() ?? '';
  if (status === 'REJECTED') {
    throw new Error(`PawaPay : dépôt refusé (${status})`);
  }

  await createPaymentRecord({
    orderId: order.id,
    provider: PaymentProvider.PAWAPAY,
    transactionId: depositId,
    amount: order.total,
    currency: 'XOF',
    status: PaymentStatus.PENDING,
  });

  const { paymentLink, ussd } = response.data;
  const amount = formatPrice(order.total);
  let instructions: string;
  if (ussd) {
    instructions = `💳 PawaPay : composez *${ussd}* sur votre téléphone pour payer ${amount}.`;
  } else if (paymentLink) {
    instructions = `💳 PawaPay : ouvrez ce lien pour payer ${amount} :\n${paymentLink}`;
  } else {
    instructions =
      `💳 PawaPay : une demande de paiement de ${amount} a été envoyée sur votre téléphone.\n` +
      'Validez-la avec votre code secret Mobile Money.';
  }

  return { instructions, depositId };
}
