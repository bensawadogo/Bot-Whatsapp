/**
 * AfriBot — commandes : sous-états SELECT_QUANTITY et CART_REVIEW (panier
 * multi-produits). Extrait de order.module.ts.
 *
 * Le panier (`session.cart`) sert à l'affichage ; le prix FACTURÉ est
 * toujours recalculé depuis la base à la création (order.service).
 */
import { messageSender } from '../../shared/sender';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import * as catalogService from '../catalog/catalog.service';
import {
  KEYWORDS_CART_ADD_MORE,
  KEYWORDS_CART_CHECKOUT,
  KEYWORDS_CART_CLEAR,
  isKeyword,
} from '../../shared/keywords';
import { OrderFlowState, type CartItem } from './order.types';
import { resetFlow } from './order.flow';
import { MAX_QUANTITY, formatCartMessage } from './order.messages';
import { t } from '../../shared/i18n';
import { getSessionLanguage } from '../../shared/i18n/session.language';

/** « modifier 2 3 » (ou « modifier 2 x3 ») → quantité de la ligne 2 = 3. */
const EDIT_LINE_RE = /^modifier\s+(\d{1,2})\s+(?:x)?(\d{1,2})$/;
/** « retirer 2 » → supprime la 2e ligne affichée. */
const REMOVE_LINE_RE = /^retirer\s+(\d{1,2})$/;

/** Sous-état SELECT_QUANTITY : lecture de la quantité puis ajout au panier. */
export async function handleQuantity(phone: string, normalized: string): Promise<void> {
  // « 3 » ou « 3 sacs » acceptés ; « 2.5 », « -1 », « deux » refusés.
  const match = /^(\d{1,3})(?:\s|$)/.exec(normalized);
  const quantity = match ? Number(match[1]) : NaN;
  const lang = await getSessionLanguage(phone);
  if (!Number.isInteger(quantity) || quantity <= 0 || quantity > MAX_QUANTITY) {
    await messageSender.sendText(phone, t(lang, 'order.quantityInvalid'));
    return;
  }

  const session = await sessionManager.getSession(phone);
  if (!session.pendingProductId) {
    await resetFlow(phone, t(lang, 'order.sessionExpired'));
    return;
  }

  const product = await catalogService.getProductById(session.pendingProductId);
  if (!product || product.stock < quantity) {
    await resetFlow(
      phone,
      t(lang, 'order.unavailableQuantity', { product: product?.name ?? t(lang, 'order.thisProduct') }),
    );
    return;
  }

  await addToCart(phone, { productId: product.id, name: product.name, quantity, unitPrice: product.price });
  await sessionManager.updateSession(phone, { orderFlow: OrderFlowState.CART_REVIEW });
  await showCart(phone);
}

/** Ajoute une ligne au panier (fusion de quantité si le produit y est déjà). */
async function addToCart(phone: string, item: CartItem): Promise<void> {
  const session = await sessionManager.getSession(phone);
  const cart: CartItem[] = session.cart ?? [];
  const existing = cart.find((c) => c.productId === item.productId);
  if (existing) {
    existing.quantity += item.quantity;
  } else {
    cart.push(item);
  }
  await sessionManager.updateSession(phone, { cart });
}

/** Sous-état CART_REVIEW : « commander », « ajouter », « modifier N Q », « retirer N », « vider ». */
export async function handleCartReview(phone: string, normalized: string): Promise<void> {
  const session = await sessionManager.getSession(phone);
  const cart = session.cart ?? [];

  if (isKeyword(normalized, KEYWORDS_CART_CHECKOUT)) return checkout(phone, cart);
  if (isKeyword(normalized, KEYWORDS_CART_ADD_MORE)) return backToCatalog(phone);
  if (isKeyword(normalized, KEYWORDS_CART_CLEAR)) return clearCart(phone);

  const edit = EDIT_LINE_RE.exec(normalized);
  if (edit) return editCartLine(phone, cart, Number(edit[1]) - 1, Number(edit[2]));

  const remove = REMOVE_LINE_RE.exec(normalized);
  if (remove) return removeCartLine(phone, cart, Number(remove[1]) - 1);

  await showCart(phone);
}

async function checkout(phone: string, cart: CartItem[]): Promise<void> {
  const lang = await getSessionLanguage(phone);
  if (cart.length === 0) {
    await messageSender.sendText(phone, t(lang, 'order.emptyCart'));
    return;
  }
  await sessionManager.updateSession(phone, { orderFlow: OrderFlowState.CONFIRM_ADDRESS });
  await messageSender.sendText(phone, t(lang, 'order.askAddress'));
}

/** Retour au catalogue sans perdre le panier en cours. */
async function backToCatalog(phone: string): Promise<void> {
  await sessionManager.setState(phone, ConversationStateEnum.BROWSING_CATALOG);
  await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'order.backToCatalog'));
}

async function clearCart(phone: string): Promise<void> {
  await sessionManager.updateSession(phone, { cart: [] });
  await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'order.cartCleared'));
}

async function editCartLine(phone: string, cart: CartItem[], index: number, quantity: number): Promise<void> {
  const lang = await getSessionLanguage(phone);
  const line = cart[index];
  if (!line || quantity < 1 || quantity > MAX_QUANTITY) {
    await messageSender.sendText(phone, t(lang, 'order.editFormat'));
    return;
  }
  // Re-vérifie le stock au moment de la modification (il peut avoir changé)
  const product = await catalogService.getProductById(line.productId);
  if (!product || product.stock < quantity) {
    await messageSender.sendText(
      phone,
      t(lang, 'order.notAvailableIn', { product: product?.name ?? t(lang, 'order.thisProduct'), quantity }),
    );
    return;
  }
  line.quantity = quantity;
  line.unitPrice = product.price; // affichage aligné sur le prix courant
  await sessionManager.updateSession(phone, { cart });
  await showCart(phone);
}

async function removeCartLine(phone: string, cart: CartItem[], index: number): Promise<void> {
  if (index >= 0 && index < cart.length) {
    cart.splice(index, 1);
    await sessionManager.updateSession(phone, { cart });
  }
  await showCart(phone);
}

/** Affiche le panier avec numéros de lignes, quantités et total. */
async function showCart(phone: string): Promise<void> {
  const session = await sessionManager.getSession(phone);
  const cart = session.cart ?? [];
  const lang = await getSessionLanguage(phone);
  if (cart.length === 0) {
    await messageSender.sendText(phone, t(lang, 'order.emptyCart'));
    return;
  }
  await messageSender.sendText(phone, formatCartMessage(cart, lang));
}
