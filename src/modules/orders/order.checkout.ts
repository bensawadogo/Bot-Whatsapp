/**
 * AfriBot — commandes : sous-états CONFIRM_ADDRESS (adresse + récapitulatif)
 * et CONFIRM_ORDER (choix COD / Mobile Money). Extrait de order.module.ts.
 */
import { messageSender } from '../../shared/sender';
import { sessionManager } from '../../shared/session';
import { KEYWORDS_PAY_COD, KEYWORDS_PAY_MOBILE_MONEY, isKeyword } from '../../shared/keywords';
import { OrderFlowState, PaymentMethod } from './order.types';
import { finalizeOrder, type PaymentInitiator } from './order.finalize';
import { formatRecapMessage } from './order.messages';

/** Sous-état CONFIRM_ADDRESS : enregistre l'adresse puis affiche le récapitulatif. */
export async function handleAddress(phone: string, message: string): Promise<void> {
  const address = message.trim();
  if (address.length < 5) {
    await messageSender.sendText(
      phone,
      'Adresse trop courte : précisez quartier et ville (ex : « Médina, Dakar, près du marché »).',
    );
    return;
  }
  await sessionManager.updateSession(phone, { orderAddress: address, orderFlow: OrderFlowState.CONFIRM_ORDER });
  await askPaymentMethod(phone);
}

/** Récapitulatif complet + choix du mode de paiement (COD ou Mobile Money). */
async function askPaymentMethod(phone: string): Promise<void> {
  const session = await sessionManager.getSession(phone);
  await messageSender.sendText(phone, formatRecapMessage(session.cart ?? [], session.orderAddress ?? ''));
}

/** Sous-état CONFIRM_ORDER : COD (1) ou Mobile Money (2). */
export async function handleConfirmation(
  payment: PaymentInitiator,
  phone: string,
  normalized: string,
): Promise<void> {
  if (isKeyword(normalized, KEYWORDS_PAY_COD)) {
    await finalizeOrder(payment, phone, PaymentMethod.COD);
    return;
  }
  if (isKeyword(normalized, KEYWORDS_PAY_MOBILE_MONEY)) {
    await finalizeOrder(payment, phone, PaymentMethod.MOBILE_MONEY);
    return;
  }
  await messageSender.sendText(phone, 'Répondez « 1 » (à la livraison) ou « 2 » (Mobile Money), ou « annuler ».');
}
