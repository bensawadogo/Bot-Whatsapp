/**
 * AfriBot — commandes : constantes et formatage des messages (fonctions pures,
 * aucun accès session / réseau). Extrait de order.module.ts.
 * Textes client : catalogue i18n (src/shared/i18n/fr.ts, clés `order.*`).
 */
import { formatPrice } from '../../shared/format';
import { t, type Lang } from '../../shared/i18n';
import type { CartItem } from './order.types';

/** Sous-état interne : création de commande en cours (verrou anti-doublon). */
export const PROCESSING_ORDER = 'PROCESSING_ORDER';
export const MAX_QUANTITY = 99;

/** Total INDICATIF du panier (le total facturé est recalculé en base). */
export function cartTotal(cart: CartItem[]): number {
  return cart.reduce((sum, c) => sum + c.quantity * c.unitPrice, 0);
}

/** Panier avec numéros de lignes, quantités et total (message client). */
export function formatCartMessage(cart: CartItem[], lang: Lang): string {
  const lines = cart.map((c, i) => `${i + 1}. ${c.name} x${c.quantity} — ${formatPrice(c.unitPrice * c.quantity)}`);
  return [
    t(lang, 'order.cart.header'),
    ...lines,
    t(lang, 'order.cart.total', { total: formatPrice(cartTotal(cart)) }),
    '',
    t(lang, 'order.cart.help'),
  ].join('\n');
}

/** Récapitulatif complet + choix du mode de paiement (COD ou Mobile Money). */
export function formatRecapMessage(cart: CartItem[], address: string, lang: Lang): string {
  const lines = cart.map((c) => `• ${c.name} x${c.quantity} — ${formatPrice(c.unitPrice * c.quantity)}`);
  return [
    t(lang, 'order.recap.header'),
    ...lines,
    t(lang, 'order.recap.delivery', { address }),
    t(lang, 'order.recap.total', { total: formatPrice(cartTotal(cart)) }),
    '',
    t(lang, 'order.recap.payment'),
  ].join('\n');
}

/** Message client : commande COD confirmée. */
export function formatCodConfirmation(ref: string, total: number, lang: Lang): string {
  return t(lang, 'order.codConfirmed', { ref, total: formatPrice(total) });
}

// Notifications COMMERÇANT : restent en français (destinataire = commerçant).

/** Notification commerçant : nouvelle commande COD. */
export function formatMerchantCodNotice(ref: string, summary: string, total: number, phone: string): string {
  return `🛒 Nouvelle commande COD #${ref} — ${summary} = ${formatPrice(total)} — ${phone}`;
}

/** Notification commerçant : nouvelle commande Mobile Money. */
export function formatMerchantMobileMoneyNotice(ref: string, summary: string, total: number, phone: string): string {
  return `🛒 Nouvelle commande #${ref} — ${summary} = ${formatPrice(total)} — ${phone} (Mobile Money)`;
}
