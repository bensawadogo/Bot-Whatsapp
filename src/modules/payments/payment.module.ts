/**
 * AfriBot — module paiements (Phase 2).
 *
 * État AWAITING_PAYMENT : le bot a créé une commande (PENDING) et doit
 * initier le paiement Mobile Money. Le client peut :
 *   - « relancer » / « réessayer » → re-générer le paiement (l'ancien PENDING
 *     passe en FAILED — un seul paiement actif par commande)
 *   - « annuler » → annuler la commande (stock restauré) + retour IDLE
 *   - envoyer son code de transaction (MODE B)
 *
 * Le webhook fournisseur (CinetPay/FedaPay/PawaPay) confirme le paiement : on
 * RE-VÉRIFIE statut ET montant auprès du fournisseur (anti-fraude) avant de
 * passer la commande à PAID, d'envoyer le reçu et de notifier le commerçant.
 */
import { logger } from '../../config/logger';
import { config } from '../../config/env';
import { messageSender } from '../../shared/sender';
import { formatPrice, shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import { notifyMerchant } from '../../shared/merchant.notifier';
import { configService, type MerchantConfigView } from '../../shared/config.service';
import {
  ConversationStateEnum,
  sessionManager,
  type ConversationState,
} from '../../shared/session';
import * as orderService from '../orders/order.service';
import { OrderStatus } from '../orders/order.types';
import type { Order } from '../orders/order.types';
import * as paymentService from './payment.service';
import { PaymentProvider } from './payment.types';
import { handleWebhook as handleProviderWebhook } from './payment.webhook.handler';
import {
  getDirectNumbers,
  handleMerchantValidation as handleDirectMerchantValidation,
  handleTransactionCode as handleDirectTransactionCode,
  sendDirectPaymentInstructions as sendDirectInstructions,
} from './payment.direct';

const { redactId } = paymentService;

/** Mots-clés client pour relancer le paiement. */
const RETRY_KEYWORDS = ['relancer', 'réessayer', 'reessayer', 'payer', '1', 'oui'];

// ---------------------------------------------------------------------------
// PaymentModule — point d'entrée conversationnel (état AWAITING_PAYMENT)
// ---------------------------------------------------------------------------

export class PaymentModule {
  /** Point d'entrée du module pour un message en état AWAITING_PAYMENT. */
  handle(phone: string, message: string, session: ConversationState): Promise<void> {
    const trimmed = message.trim();
    const normalized = trimmed.toLowerCase();

    // « annuler » disponible à tout moment
    if (normalized === 'annuler' || normalized === 'cancel') {
      return cancelPaymentAndOrder(phone, session.currentOrderId);
    }

    if (RETRY_KEYWORDS.includes(normalized)) {
      return this.initiatePayment(phone, session.currentOrderId ?? '');
    }

    // Tout autre message alphanumérique ≥ 8 caractères = code de transaction
    // (MODE B — codes Wave/Orange/Moov de 8 à 12 caractères).
    if (trimmed.length >= 8 && /^[A-Za-z0-9]+$/.test(trimmed)) {
      return this.handleTransactionCode(phone, trimmed);
    }

    logger.debug(`PaymentModule.handle(${redactPhone(phone)}) : message non reconnu`);
    return messageSender.sendText(
      phone,
      'Votre paiement est en cours. Répondez « relancer » pour un nouveau lien, ou « annuler » pour annuler.',
    );
  }

  /** Détecte le fournisseur de paiement depuis la config (CinetPay → FedaPay). */
  private preferredProvider(): {
    provider: PaymentProvider;
    createLink: (order: Order) => Promise<{ paymentUrl: string; transactionId: string }>;
  } {
    const cp = config.payment.cinetpay;
    if (cp.siteId && cp.apiKey && cp.notifyUrl) {
      return { provider: PaymentProvider.CINETPAY, createLink: paymentService.createCinetPayLink };
    }
    if (config.payment.fedapay.secretKey) {
      return { provider: PaymentProvider.FEDAPAY, createLink: paymentService.createFedaPayLink };
    }
    throw new Error("Aucun fournisseur de paiement (CinetPay/FedaPay) n'est configuré");
  }

  /**
   * Initie (ou relance) le paiement d'une commande PENDING.
   *
   * STRATÉGIE PROGRESSIVE (MODULE 2) :
   *   COD      → rappel « paiement à la livraison »
   *   PAWAPAY  → dépôt PawaPay si le token existe (repli DIRECT si échec)
   *   DIRECT   → instructions de virement Wave/Orange/Moov + Payment PENDING
   *   sinon    → lien CinetPay / FedaPay
   */
  async initiatePayment(phone: string, orderId: string): Promise<void> {
    if (!orderId) {
      await sessionManager.setState(phone, ConversationStateEnum.IDLE);
      await messageSender.sendText(phone, 'Session expirée. Tapez « catalogue » pour recommencer.');
      return;
    }

    try {
      const order = await orderService.getOrderById(orderId);
      if (!order) {
        logger.warn(`initiatePayment : commande ${orderId} introuvable (${redactPhone(phone)})`);
        await sessionManager.setState(phone, ConversationStateEnum.IDLE);
        await messageSender.sendText(phone, 'Commande introuvable. Tapez « catalogue » pour recommencer.');
        return;
      }
      if (!(await this.ensurePayable(phone, order))) return;

      const cfg = await configService.getConfig();
      if (cfg.isConfigured && cfg.paymentMode === 'COD') {
        await this.initiateCod(phone, order);
      } else if (paymentService.isPawaPayEnabled()) {
        await this.initiatePawaPay(phone, order, cfg);
      } else if (this.wantsDirect(cfg)) {
        await this.initiateDirect(phone, order, cfg);
      } else {
        await this.initiateAggregatorLink(phone, order);
      }
    } catch (err) {
      logger.error(`initiatePayment ${redactPhone(phone)} / ${orderId} : ${String(err)}`);
      await messageSender.sendText(
        phone,
        'Impossible de générer le lien de paiement. Réessayez plus tard ou tapez « aide ».',
      );
    }
  }

  /** Refuse de (re)lancer un paiement si la commande n'est plus payable. */
  private async ensurePayable(phone: string, order: Order): Promise<boolean> {
    const ref = shortRef(order.id);
    if (order.status !== OrderStatus.PENDING) {
      await messageSender.sendText(
        phone,
        `La commande #${ref} n'est plus en attente de paiement (statut : ${order.status}).`,
      );
      return false;
    }
    if (await paymentService.hasSuccessfulPayment(order.id)) {
      await messageSender.sendText(phone, `✅ La commande #${ref} est déjà payée. Merci !`);
      return false;
    }
    return true;
  }

  /** MODE A — COD : le client paie le livreur, rien à initier. */
  private async initiateCod(phone: string, order: Order): Promise<void> {
    const ref = shortRef(order.id);
    await messageSender.sendText(
      phone,
      `💵 Paiement à la LIVRAISON pour la commande #${ref}.\n` +
        `Préparez ${formatPrice(order.total)} — le livreur vous les collecte.\n\n` +
        'Tapez « annuler » pour annuler.',
    );
    await notifyMerchant(`💵 Commande COD #${ref} — ${formatPrice(order.total)} — ${phone}`);
  }

  /** MODE B — choisi au dashboard, ou numéros .env présents sans dashboard. */
  private wantsDirect(cfg: MerchantConfigView): boolean {
    if (cfg.isConfigured) return cfg.paymentMode === 'DIRECT';
    const n = getDirectNumbers(cfg);
    return Boolean(n.wave || n.orange || n.moov);
  }

  /** MODE B — virement direct (un seul Payment PENDING DIRECT réutilisé). */
  private async initiateDirect(phone: string, order: Order, cfg: MerchantConfigView): Promise<void> {
    await paymentService.failPendingForOrder(order.id, PaymentProvider.DIRECT);
    await this.sendDirectPaymentInstructions(phone, order, cfg);
    await sessionManager.setState(phone, ConversationStateEnum.AWAITING_PAYMENT);
    await notifyMerchant(
      `💰 Attente du virement du client pour #${shortRef(order.id)} — ${formatPrice(order.total)}`,
    );
  }

  /** MODE C — PawaPay, repli automatique MODE B en cas d'échec. */
  private async initiatePawaPay(phone: string, order: Order, cfg: MerchantConfigView): Promise<void> {
    await paymentService.failPendingForOrder(order.id);
    try {
      const { instructions } = await paymentService.createPawaPayDeposit(order);
      await messageSender.sendText(phone, instructions);
      await notifyMerchant(
        `🏦 Dépôt PawaPay créé pour #${shortRef(order.id)} — ${formatPrice(order.total)}`,
      );
    } catch (err) {
      logger.warn(`PawaPay indisponible, repli MODE B : ${String(err)}`);
      await this.initiateDirect(phone, order, cfg);
    }
  }

  /** Agrégateurs historiques (liens CinetPay / FedaPay). */
  private async initiateAggregatorLink(phone: string, order: Order): Promise<void> {
    const ref = shortRef(order.id);
    const { provider, createLink } = this.preferredProvider();
    await paymentService.failPendingForOrder(order.id);
    const { paymentUrl, transactionId } = await createLink(order);
    logger.info(
      `Lien paiement ${provider} généré : ${redactId(transactionId)} (${formatPrice(order.total)} — ${redactPhone(phone)})`,
    );
    const label = provider === PaymentProvider.CINETPAY ? 'CinetPay' : 'FedaPay';
    await messageSender.sendText(
      phone,
      `💳 ${label}\nPour régler votre commande #${ref} (${formatPrice(order.total)}),\n` +
        `cliquez sur le lien ci-dessous :\n${paymentUrl}\n\nRépondez « relancer » si le lien ne fonctionne pas.`,
    );
    await notifyMerchant(
      `💳 Paiement en attente — commande #${ref} — ${formatPrice(order.total)} — ${phone}`,
    );
  }

  // ---------------------------------------------------------------------------
  // Webhook fournisseur — délégué à payment.webhook.handler.ts
  // ---------------------------------------------------------------------------

  /** Traite un webhook fournisseur validé (voir payment.webhook.handler.ts). */
  handleWebhook(body: unknown): Promise<void> {
    return handleProviderWebhook(body);
  }

  // ---------------------------------------------------------------------------
  // MODE B — virement direct Wave / Orange Money / Moov (payment.direct.ts)
  // ---------------------------------------------------------------------------

  /**
   * Garantit le Payment PENDING DIRECT de la commande (idempotent) puis
   * envoie les instructions de virement au client.
   */
  sendDirectPaymentInstructions(
    phone: string,
    order: Order,
    cfg?: MerchantConfigView,
  ): Promise<void> {
    return sendDirectInstructions(phone, order, cfg);
  }

  /** Le client a envoyé son code de transaction (voir payment.direct.ts). */
  handleTransactionCode(phone: string, code: string): Promise<void> {
    return handleDirectTransactionCode(phone, code);
  }

  /**
   * Validation manuelle du commerçant : « VALIDER {ref} » / « REFUSER {ref} ».
   * @returns true si le message correspond à une validation/refus de paiement.
   */
  handleMerchantValidation(merchantPhone: string, msg: string): Promise<boolean> {
    return handleDirectMerchantValidation(merchantPhone, msg);
  }
}

// ---------------------------------------------------------------------------
// Fonctions utilitaires privées (module-level)
// ---------------------------------------------------------------------------

/** Annule la commande en cours (stock restauré) et ses paiements PENDING. */
async function cancelPaymentAndOrder(phone: string, orderId?: string): Promise<void> {
  if (!orderId) {
    await sessionManager.setState(phone, ConversationStateEnum.IDLE);
    await messageSender.sendText(phone, 'Aucune commande en cours. Tapez « catalogue » pour commencer.');
    return;
  }
  const cancelled = await orderService.cancelOrderAndRestock(orderId);
  if (!cancelled) {
    logger.warn(`cancelPaymentAndOrder : commande ${orderId} non annulable`);
    await messageSender.sendText(
      phone,
      `La commande #${shortRef(orderId)} ne peut plus être annulée (déjà payée ou traitée). Tapez « aide » pour contacter la boutique.`,
    );
    return;
  }
  await paymentService.failPendingForOrder(orderId);
  await sessionManager.setState(phone, ConversationStateEnum.IDLE);
  await messageSender.sendText(phone, 'Paiement annulé. Commande annulée. Tapez « catalogue » pour recommencer.');
}
