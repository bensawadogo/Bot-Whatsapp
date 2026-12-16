/**
 * AfriBot — module catalogue.
 *
 * Reçoit les messages quand la session est en BROWSING_CATALOG.
 * Comportements :
 *   - numéro tapé ("1".."10") → détail du produit de la page courante
 *   - "suivant" / "retour" → pagination (10 produits max par page)
 *   - "commander" → démarre le flow de commande (OrderModule)
 *   - recherche libre → liste filtrée
 * La page courante (numéros → productIds) est cachée dans Redis avec le
 * même TTL que les sessions (30 min).
 */
import { redis } from '../../config/redis';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { messageSender, type Button } from '../../shared/sender';
import { formatPrice } from '../../shared/format';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import { redactPhone } from '../../shared/phone';
import {
  CATALOG_SEARCH_STOPWORDS,
  KEYWORDS_CATALOG_EXIT,
  KEYWORDS_CATALOG_NEXT,
  KEYWORDS_CATALOG_ORDER,
  KEYWORDS_CATALOG_PREVIOUS,
  isKeyword,
  normalizeInput,
} from '../../shared/keywords';
import { t } from '../../shared/i18n';
import { getSessionLanguage } from '../../shared/i18n/session.language';
import * as catalogService from './catalog.service';
import type { Product } from './catalog.types';

/** Produits maximum par page (payload léger 2G/3G — docs/TODO.md Phase 1). */
const PRODUCTS_PER_PAGE = 10;

/**
 * Termes de recherche utiles d'un message : retire les mots d'intention
 * catalogue et les mots vides (« c'est combien le riz ? » → « riz »).
 * Les mots conservés gardent leurs accents (recherche SQL fidèle).
 * Chaîne vide → l'utilisateur demande simplement la liste.
 */
export function extractSearchQuery(message: string): string {
  return message
    .toLowerCase()
    .replace(/[?!]/g, ' ')
    .split(/\s+/)
    .filter((word) => {
      const key = normalizeInput(word).replace(/[^a-z0-9]/g, '');
      return key !== '' && !CATALOG_SEARCH_STOPWORDS.has(key);
    })
    .join(' ');
}

/** Sous-état courant du catalogue (page + correspondance numéros). */
interface CatalogPageState {
  page: number;
  productIds: string[];
}

export class CatalogModule {
  private readonly pagePrefix: string;

  constructor() {
    this.pagePrefix = `${config.redis.prefix}catalog:page:`;
  }

  /** Envoie la liste produits paginée (pagination SQL — scalable, message léger 2G/3G). */
  async sendCatalog(phone: string, page = 0): Promise<void> {
    const requested = Math.max(0, Math.floor(page));
    const lang = await getSessionLanguage(phone);
    let paged = await catalogService.listProductsPaginated({
      page: requested + 1,
      limit: PRODUCTS_PER_PAGE,
    });
    if (paged.total === 0) {
      await messageSender.sendText(phone, t(lang, 'catalog.empty'));
      return;
    }

    const totalPages = Math.max(1, paged.totalPages);
    const safePage = Math.min(requested, totalPages - 1);
    if (safePage !== requested) {
      paged = await catalogService.listProductsPaginated({
        page: safePage + 1,
        limit: PRODUCTS_PER_PAGE,
      });
    }
    const slice = paged.products;

    await this.savePage(phone, { page: safePage, productIds: slice.map((p) => p.id) });

    const items = slice.map((product, index) => ({
      productId: product.id,
      title: `${safePage * PRODUCTS_PER_PAGE + index + 1}. ${product.name} — ${formatPrice(product.price)}`,
      ...(product.description !== '' && { description: product.description.slice(0, 60) }),
    }));

    const pageHint = totalPages > 1 ? t(lang, 'catalog.pageHint', { page: safePage + 1, pages: totalPages }) : '';
    await messageSender.sendList(phone, `${t(lang, 'catalog.title')}${pageHint}`, items);
  }

  /** Envoie le détail produit : photo compressée + prix + stock + boutons. */
  async sendProductDetail(phone: string, product: Product): Promise<void> {
    await sessionManager.updateSession(phone, { pendingProductId: product.id });

    const lang = await getSessionLanguage(phone);
    const stockHint =
      product.stock > 0 ? t(lang, 'catalog.inStock', { stock: product.stock }) : t(lang, 'catalog.outOfStock');
    const detail = t(lang, 'catalog.detail', {
      name: product.name,
      description: product.description,
      price: formatPrice(product.price),
      stock: stockHint,
    });

    if (product.imageUrl !== '') {
      await messageSender.sendImage(phone, product.imageUrl, detail);
    } else {
      await messageSender.sendText(phone, detail);
    }

    // Libellés des boutons NON traduits : le texte du bouton revient comme
    // message et doit rester un mot-clé compris (« commander », « retour »).
    const buttons: Button[] = [{ id: 'order', label: 'Commander' }, { id: 'back', label: 'Retour' }];
    await messageSender.sendButtons(phone, t(lang, 'catalog.whatNext'), buttons);
  }

  /**
   * Point d'entrée du module (état BROWSING_CATALOG, ou depuis IDLE quand le
   * router détecte une intention catalogue — il transmet alors le texte brut).
   */
  async handle(phone: string, message: string): Promise<void> {
    const normalized = normalizeInput(message);

    if (await this.handleNavigation(phone, normalized)) return;

    // Sélection par numéro tapé (habitude SMS) ou titre de ligne de liste « 3. Riz… »
    const selection = /^(\d{1,2})(?:\.(?:\s.*)?)?$/.exec(normalized);
    if (selection) {
      await this.handleSelection(phone, Number(selection[1]));
      return;
    }

    // Démarrage de commande (bouton "Commander" ou texte)
    if (isKeyword(normalized, KEYWORDS_CATALOG_ORDER)) {
      await this.handleOrderRequest(phone);
      return;
    }

    // « catalogue », « produits », « voir », « c'est combien ? »... (ou vide)
    // → liste complète. Sinon recherche libre sur les mots restants.
    const query = extractSearchQuery(message);
    if (query === '') {
      await this.sendCatalog(phone, 0);
      return;
    }
    await this.handleSearch(phone, query);
  }

  /** Pagination / sortie. Retourne true si le message a été consommé. */
  private async handleNavigation(phone: string, normalized: string): Promise<boolean> {
    if (isKeyword(normalized, KEYWORDS_CATALOG_NEXT)) {
      const page = (await this.loadPage(phone))?.page ?? 0;
      await this.sendCatalog(phone, page + 1);
      return true;
    }
    if (isKeyword(normalized, KEYWORDS_CATALOG_PREVIOUS)) {
      const page = (await this.loadPage(phone))?.page ?? 0;
      await this.sendCatalog(phone, Math.max(0, page - 1));
      return true;
    }
    if (isKeyword(normalized, KEYWORDS_CATALOG_EXIT)) {
      await sessionManager.setState(phone, ConversationStateEnum.IDLE);
      await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'catalog.backToMenu'));
      return true;
    }
    return false;
  }

  private async handleSelection(phone: string, selection: number): Promise<void> {
    const product = await this.resolveSelection(phone, selection);
    if (!product) {
      await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'catalog.unknownNumber'));
      return;
    }
    await this.sendProductDetail(phone, product);
  }

  private async handleOrderRequest(phone: string): Promise<void> {
    const session = await sessionManager.getSession(phone);
    if (!session.pendingProductId) {
      await messageSender.sendText(phone, t(await getSessionLanguage(phone), 'catalog.chooseFirst'));
      return;
    }
    await this.startOrder(phone, session.pendingProductId);
  }

  /** Démarre le flow de commande : session → ORDERING + sous-état quantité. */
  async startOrder(phone: string, productId: string): Promise<void> {
    const product = await catalogService.getProductById(productId);
    const lang = await getSessionLanguage(phone);
    if (!product) {
      await messageSender.sendText(phone, t(lang, 'catalog.unavailable'));
      return;
    }
    if (product.stock <= 0) {
      await messageSender.sendText(phone, t(lang, 'catalog.outOfStockNamed', { product: product.name }));
      return;
    }

    // Nouvelle commande : on détache toute commande précédente de la session
    // (sinon « annuler » viserait une ancienne commande, éventuellement payée).
    // Le panier est conservé (« ajouter » depuis le panier repasse par ici).
    await sessionManager.updateSession(phone, {
      pendingProductId: productId,
      orderFlow: 'SELECT_QUANTITY',
      currentOrderId: undefined,
      lastOrderId: undefined,
    });
    await sessionManager.setState(phone, ConversationStateEnum.ORDERING);

    await messageSender.sendText(
      phone,
      t(lang, 'catalog.askQuantity', { product: product.name, price: formatPrice(product.price) }),
    );
  }

  /** Charge l'état de page courant (numéros → productIds) depuis Redis. */
  private async loadPage(phone: string): Promise<CatalogPageState | null> {
    const raw = await redis.get(this.pagePrefix + phone);
    if (!raw) return null;
    try {
      return JSON.parse(raw) as CatalogPageState;
    } catch {
      return null;
    }
  }

  /** Persiste l'état de page courant dans Redis (TTL sessions). */
  private async savePage(phone: string, state: CatalogPageState): Promise<void> {
    await redis.set(this.pagePrefix + phone, JSON.stringify(state), 'EX', config.redis.sessionTtl);
  }

  /** Résout le numéro tapé vers le produit de la page courante. */
  private async resolveSelection(phone: string, selection: number): Promise<Product | null> {
    const page = await this.loadPage(phone);
    if (!page) return null;
    const productId = page.productIds[selection - 1];
    if (!productId) return null;
    return catalogService.getProductById(productId);
  }

  /** Recherche libre : liste filtrée (pagination SQL) ou message "aucun résultat". */
  private async handleSearch(phone: string, query: string): Promise<void> {
    logger.debug(`Recherche catalogue pour ${redactPhone(phone)} : "${query}"`);
    const paged = await catalogService.listProductsPaginated({
      query,
      page: 1,
      limit: PRODUCTS_PER_PAGE,
    });
    const results = paged.products;
    const lang = await getSessionLanguage(phone);
    if (results.length === 0) {
      await messageSender.sendText(phone, t(lang, 'catalog.noMatch'));
      return;
    }

    await this.savePage(phone, { page: 0, productIds: results.map((p) => p.id) });
    const items = results.map((product, index) => ({
      productId: product.id,
      title: `${index + 1}. ${product.name} — ${formatPrice(product.price)}`,
      ...(product.description !== '' && { description: product.description.slice(0, 60) }),
    }));
    await messageSender.sendList(phone, t(lang, 'catalog.results', { query }), items);
  }
}
