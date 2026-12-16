/**
 * AfriBot — module commandes (flow conversationnel + panier multi-produits).
 *
 * Sous-états internes (persistés en session Redis — survivent aux
 * redémarrages) :
 *   SELECT_QUANTITY → CART_REVIEW → CONFIRM_ADDRESS → CONFIRM_ORDER
 *   → COD (confirmation immédiate) ou Mobile Money (paiement Phase 2).
 * « annuler » est disponible à chaque sous-état.
 *
 * Ce fichier ne garde que le routage par sous-état ; la logique est répartie
 * dans order.cart (panier), order.checkout (adresse / mode de paiement),
 * order.finalize (création de la commande), order.flow (annulation, reset,
 * envois best effort) et order.messages (textes).
 *
 * Le panier (`session.cart`) sert à l'affichage ; le prix FACTURÉ est
 * toujours recalculé depuis la base à la création (order.service).
 */
import { messageSender } from '../../shared/sender';
import type { ConversationState } from '../../shared/session';
import { KEYWORDS_CANCEL, isKeyword, normalizeInput } from '../../shared/keywords';
import { PaymentModule } from '../payments/payment.module';
import { OrderFlowState } from './order.types';
import { handleCartReview, handleQuantity } from './order.cart';
import { handleAddress, handleConfirmation } from './order.checkout';
import type { PaymentInitiator } from './order.finalize';
import { cancelOrder, resetFlow } from './order.flow';
import { PROCESSING_ORDER } from './order.messages';
import { t } from '../../shared/i18n';
import { getSessionLanguage } from '../../shared/i18n/session.language';

export class OrderModule {
  constructor(private readonly payment: PaymentInitiator = new PaymentModule()) {}

  /** Point d'entrée du module pour un message en état ORDERING. */
  async handle(phone: string, message: string, session: ConversationState): Promise<void> {
    const normalized = normalizeInput(message);

    // « annuler » disponible à tout sous-état
    if (isKeyword(normalized, KEYWORDS_CANCEL)) {
      await cancelOrder(phone);
      return;
    }

    switch (session.orderFlow) {
      case OrderFlowState.SELECT_QUANTITY:
        await handleQuantity(phone, normalized);
        break;
      case OrderFlowState.CART_REVIEW:
        await handleCartReview(phone, normalized);
        break;
      case OrderFlowState.CONFIRM_ADDRESS:
        await handleAddress(phone, message);
        break;
      case OrderFlowState.CONFIRM_ORDER:
        await handleConfirmation(this.payment, phone, normalized);
        break;
      case PROCESSING_ORDER:
        await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'order.wait'));
        break;
      default:
        await resetFlow(phone, t(await getSessionLanguage(phone), 'order.restart'));
        break;
    }
  }
}
