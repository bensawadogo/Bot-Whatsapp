/**
 * AfriBot — commandes : constantes et formatage des messages (fonctions pures,
 * aucun accès session / réseau). Extrait de order.module.ts.
 */
import { formatPrice } from '../../shared/format';
import type { CartItem } from './order.types';

/** Sous-état interne : création de commande en cours (verrou anti-doublon). */
export const PROCESSING_ORDER = 'PROCESSING_ORDER';
export const MAX_QUANTITY = 99;

export const MSG_WAIT = 'Une commande est en cours de traitement, patientez quelques secondes.';
export const MSG_EMPTY_CART = 'Votre panier est vide. Tapez « catalogue » pour choisir un produit.';
export const MSG_SESSION_EXPIRED = 'Session expirée. Tapez « catalogue » pour recommencer.';
export const MSG_ORDER_CANCELLED = 'Commande annulée. Tapez « catalogue » pour recommencer.';

/** Total INDICATIF du panier (le total facturé est recalculé en base). */
export function cartTotal(cart: CartItem[]): number {
  return cart.reduce((sum, c) => sum + c.quantity * c.unitPrice, 0);
}

/** Panier avec numéros de lignes, quantités et total. */
export function formatCartMessage(cart: CartItem[]): string {
  const lines = cart.map((c, i) => `${i + 1}. ${c.name} x${c.quantity} — ${formatPrice(c.unitPrice * c.quantity)}`);
  return [
    '🛒 Votre panier :',
    ...lines,
    `Total : ${formatPrice(cartTotal(cart))}`,
    '',
    '« commander » pour valider, « ajouter » pour un autre produit,',
    '« modifier N Q » pour changer une quantité, « retirer N » pour enlever',
    'une ligne, « vider » pour tout effacer.',
  ].join('\n');
}

/** Récapitulatif complet + choix du mode de paiement (COD ou Mobile Money). */
export function formatRecapMessage(cart: CartItem[], address: string): string {
  const lines = cart.map((c) => `• ${c.name} x${c.quantity} — ${formatPrice(c.unitPrice * c.quantity)}`);
  return [
    '📋 Récapitulatif de la commande :',
    ...lines,
    `Livraison : ${address}`,
    `Total : ${formatPrice(cartTotal(cart))}`,
    '',
    'Paiement :',
    '1. À la livraison (espèces)',
    '2. Mobile Money (Wave, Orange, MTN, Moov)',
    '',
    'Répondez 1 ou 2 (ou « annuler »).',
  ].join('\n');
}

/** Message client : commande COD confirmée. */
export function formatCodConfirmation(ref: string, total: number): string {
  return `✅ Commande confirmée !\n\nRéférence : ${ref}\nTotal à payer à la livraison : ${formatPrice(total)}\n\nMerci de votre confiance !`;
}

/** Notification commerçant : nouvelle commande COD. */
export function formatMerchantCodNotice(ref: string, summary: string, total: number, phone: string): string {
  return `🛒 Nouvelle commande COD #${ref} — ${summary} = ${formatPrice(total)} — ${phone}`;
}

/** Notification commerçant : nouvelle commande Mobile Money. */
export function formatMerchantMobileMoneyNotice(ref: string, summary: string, total: number, phone: string): string {
  return `🛒 Nouvelle commande #${ref} — ${summary} = ${formatPrice(total)} — ${phone} (Mobile Money)`;
}
