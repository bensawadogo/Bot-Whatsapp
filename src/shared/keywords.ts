/**
 * AfriBot — mots-clés de dialogue (source unique) + normalisation des saisies.
 *
 * Toutes les comparaisons se font sur la forme normalisée (`normalizeInput`) :
 * minuscules, sans accents, sans ponctuation finale, espaces compactés.
 * Les listes ci-dessous sont donc écrites SANS accents.
 */

/**
 * Normalise une saisie WhatsApp : trim, minuscules, accents retirés,
 * « ? » / « ! » retirés, espaces multiples compactés (tolérant SMS/2G).
 */
export function normalizeInput(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[?!]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Vrai si la saisie normalisée est exactement l'un des mots-clés. */
export function isKeyword(normalized: string, keywords: readonly string[]): boolean {
  return keywords.includes(normalized);
}

// ---------------------------------------------------------------------------
// Commandes globales (router)
// ---------------------------------------------------------------------------

/** Retour au menu principal (tous états). */
export const KEYWORDS_MENU = ['menu', 'accueil', 'salut', 'bonjour', 'bonsoir', 'salam'] as const;
/** Demande d'agent humain (tous états). */
export const KEYWORDS_ESCALATION = ['aide', 'humain', 'agent'] as const;
/** Annulation (commande, paiement, navigation). */
export const KEYWORDS_CANCEL = ['annuler', 'cancel'] as const;
/** Menu de choix de la langue (Français / Mooré / Dioula), tous états. */
export const KEYWORDS_LANGUAGE = ['langue', 'langues', 'language'] as const;
/** Déclenchement de l'onboarding commerçant guidé. */
export const KEYWORD_ONBOARDING = 'activer';

// ---------------------------------------------------------------------------
// Intentions à l'état IDLE
// ---------------------------------------------------------------------------

export const KEYWORDS_INTENT_CATALOG = [
  'catalogue',
  'produits',
  'produit',
  'prix',
  'stock',
  'dispo',
  'combien',
  'cout',
  'coute',
  'voir',
  'list',
  'liste',
] as const;
export const KEYWORDS_INTENT_ORDER = ['commander', 'commande', 'acheter', 'achate', 'veut', 'veux'] as const;
export const KEYWORDS_INTENT_PAYMENT = [
  'payer',
  'paiement',
  'payment',
  'mobile',
  'money',
  'wave',
  'mtn',
  'moov',
  'orange',
] as const;

// ---------------------------------------------------------------------------
// Catalogue
// ---------------------------------------------------------------------------

/** Saisies qui demandent la liste complète (page 1) plutôt qu'une recherche. */
export const KEYWORDS_CATALOG_SHOW = ['catalogue', 'produits', 'produit', 'liste', 'list', 'voir', 'menu'] as const;
/**
 * Mots ignorés pour la recherche libre : mots d'intention catalogue + mots
 * vides (« c'est combien le riz » → recherche « riz »).
 */
export const CATALOG_SEARCH_STOPWORDS: ReadonlySet<string> = new Set([
  ...KEYWORDS_INTENT_CATALOG,
  'menu',
  'le',
  'la',
  'les',
  'l',
  'de',
  'du',
  'des',
  'd',
  'un',
  'une',
  'cest',
  'est',
  'quel',
  'quels',
  'quelle',
  'quelles',
  'vos',
  'votre',
  'je',
  'veux',
  'svp',
  'stp',
  'tous',
  'tout',
  'toute',
  'toutes',
]);
export const KEYWORDS_CATALOG_NEXT = ['suivant'] as const;
export const KEYWORDS_CATALOG_PREVIOUS = ['precedent', 'retour'] as const;
export const KEYWORDS_CATALOG_EXIT = ['fin'] as const;
export const KEYWORDS_CATALOG_ORDER = ['commander'] as const;

// ---------------------------------------------------------------------------
// Commande (panier + confirmation)
// ---------------------------------------------------------------------------

export const KEYWORDS_CART_CHECKOUT = ['commander', '1'] as const;
export const KEYWORDS_CART_ADD_MORE = ['ajouter', 'catalogue'] as const;
export const KEYWORDS_CART_CLEAR = ['vider'] as const;
export const KEYWORDS_PAY_COD = ['1', 'cod', 'especes', 'livraison'] as const;
export const KEYWORDS_PAY_MOBILE_MONEY = ['2', 'mobile money', 'momo', 'wave'] as const;
