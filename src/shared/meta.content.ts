/**
 * AfriBot — conformité Meta : contrôle du CONTENU des messages.
 *
 * Longueur maximale, raccourcisseurs d'URL, thèmes sensibles et termes
 * promotionnels (interdits dans un message de service hors template approuvé).
 * Façade publique : meta.compliance.ts.
 */

/** Longueur maximale du corps d'un message texte Cloud API (Meta, 2026). */
export const MAX_BODY_LENGTH = 1028;

/**
 * Termes promotionnels interdits dans un message de SERVICE (non-template).
 * Une offre commerciale doit passer par un template MARKETING approuvé.
 * Comparaison sur MOTS ENTIERS, insensible à la casse et aux accents
 * (« promo » ne bloque pas « promoteur », « solde » ne bloque pas « consolider »).
 */
const PROMOTIONAL_TERMS: readonly string[] = [
  'offre spéciale',
  'promotion',
  'promo',
  'réduction',
  '-50%',
  'remise exceptionnelle',
  'solde',
  'gratuit pour tous',
  'profitez vite',
  'dernière chance',
  'abonnez-vous',
  'achetez maintenant',
  'nouveauté exclusive',
];

/**
 * Thèmes sensibles qui déclenchent une revue/ban Meta — MOTS ENTIERS :
 * « sélection » ne contient pas « élection », « unisexe » ne contient pas « sexe ».
 */
const SENSITIVE_TERMS: readonly string[] = [
  'sexe',
  'sexuel',
  'sexuelle',
  'porno',
  'pornographie',
  'pornographique',
  'érotique',
  'préservatif',
  'élection',
  'candidat',
  'votez',
  'parti politique',
  'église',
  'mosquée',
  'conversion religieuse',
];

/** Domaines de raccourcisseurs d'URL bloqués par Meta (comparés à l'HÔTE exact). */
const URL_SHORTENERS: readonly string[] = [
  'bit.ly',
  'tinyurl.com',
  't.co',
  'goo.gl',
  'is.gd',
  'cutt.ly',
  'rebrand.ly',
  'shorturl.at',
  'ow.ly',
  'rb.gy',
];

/** Résultat de `checkMessageCompliance()`. */
export interface ComplianceResult {
  valid: boolean;
  /** Motif du refus (affiché dans les logs + renvoyé à l'API). */
  reason?: string;
  /** Reformulation proposée pour rendre le message conforme. */
  suggestion?: string;
}

/**
 * Catégorie de contrôle de contenu :
 *  - 'service'  : message libre → promotion ET contenu sensible interdits ;
 *  - 'template' : template Meta approuvé → promotion autorisée ;
 *  - 'catalog'  : données du catalogue du commerçant (noms, descriptions) →
 *                 seuls les contrôles structurels (vide, longueur, URL raccourcie).
 */
export type ContentKind = 'service' | 'template' | 'catalog';

/** Minuscules sans accents (« ARRÊT » → « arret », « Élection » → « election »). */
export function foldAccents(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase();
}

/** Échappe une chaîne pour l'insérer dans une RegExp. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Premier terme de `terms` présent en MOT ENTIER dans `folded` (déjà replié),
 * pluriel en -s / -x toléré. Les bornes sont « non alphanumérique » : un terme
 * contenu dans un mot plus long (« sélection », « unisexe ») ne déclenche rien.
 */
function findWholeTerm(folded: string, terms: readonly string[]): string | undefined {
  return terms.find((term) => {
    const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(foldAccents(term))}(s|x)?(?=$|[^a-z0-9])`);
    return pattern.test(folded);
  });
}

/** Raccourcisseur d'URL présent (comparaison sur l'HÔTE exact, pas sous-chaîne). */
function findShortener(folded: string): string | undefined {
  const hosts = folded.match(/(?:https?:\/\/)?(?:[a-z0-9-]{1,63}\.){1,8}[a-z]{2,24}/g) ?? [];
  for (const raw of hosts) {
    const host = raw.replace(/^https?:\/\//, '').replace(/^www\./, '');
    const shortener = URL_SHORTENERS.find((domain) => host === domain || host.endsWith(`.${domain}`));
    if (shortener) return shortener;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// 1. checkMessageCompliance — validation du contenu
// ---------------------------------------------------------------------------

/**
 * Vérifie qu'un message respecte les règles de contenu Meta.
 *
 * @param message Texte du message (corps).
 * @param type    'template' = message pré-approuvé (promotion autorisée),
 *                'catalog'  = données catalogue (pas de filtre lexical),
 *                tout le reste = message de service (promotion interdite).
 */
export function checkMessageCompliance(message: string, type: ContentKind | string): ComplianceResult {
  const isTemplate = type === 'template';
  const isCatalog = type === 'catalog';
  const folded = foldAccents(message);

  // 1) Message vide (Meta refuse un corps vide)
  if (message.trim().length === 0) {
    return { valid: false, reason: 'Message vide' };
  }

  // 2) Longueur maximale du corps
  if (message.length > MAX_BODY_LENGTH) {
    return {
      valid: false,
      reason: `Message trop long (${message.length} caractères, maximum ${MAX_BODY_LENGTH})`,
      suggestion: `${message.slice(0, MAX_BODY_LENGTH - 3)}...`,
    };
  }

  // 3) Raccourcisseurs d'URL (phishing / spam — bloqués par Meta)
  const shortener = findShortener(folded);
  if (shortener) {
    return {
      valid: false,
      reason: `URL raccourcie détectée (${shortener}) — Meta bloque les raccourcisseurs`,
      suggestion: 'Utilisez le lien complet (https://...) dans le message.',
    };
  }

  // Les données du catalogue (saisies par le commerçant) ne passent pas par
  // le filtre lexical : un produit « Préservatifs » en pharmacie est légitime.
  if (isCatalog) return { valid: true };

  // 4) Contenu sensible (sexuel, politique, religieux) — jamais autorisé
  const sensitive = findWholeTerm(folded, SENSITIVE_TERMS);
  if (sensitive) {
    return {
      valid: false,
      reason: `Contenu sensible détecté (« ${sensitive} ») — interdit par la politique Meta`,
      suggestion: 'Reformulez le message sans référence sexuelle, politique ou religieuse.',
    };
  }

  // 5) Promotion dans un message de service (hors template approuvé)
  if (!isTemplate) {
    const promo = findWholeTerm(folded, PROMOTIONAL_TERMS);
    if (promo) {
      return {
        valid: false,
        reason: `Terme promotionnel « ${promo} » dans un message de service — utilisez un template MARKETING`,
        suggestion: 'Retirez le terme promotionnel ou passez par un template approuvé par Meta.',
      };
    }
  }

  return { valid: true };
}
