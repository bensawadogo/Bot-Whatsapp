/**
 * AfriBot — masquage des secrets renvoyés par l'API dashboard.
 *
 * Un jeton (Meta, PawaPay…) ne doit JAMAIS repartir en clair vers le navigateur :
 * XSS, extension, historique réseau ou capture d'écran le feraient fuiter.
 * Le dashboard reçoit « ••••abcd » ; s'il le renvoie tel quel dans un PUT, on
 * l'IGNORE (sinon le simple fait d'enregistrer le formulaire écraserait le vrai
 * jeton par son masque).
 */

/** Préfixe des valeurs masquées (4 puces Unicode). */
export const MASK_PREFIX = '••••';

/** « EAAGm0PX4ZCpsBA... » → « ••••BA12 » ; null/vide → null ; trop court → « •••• ». */
export function maskSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  if (value.length <= 8) return MASK_PREFIX;
  return `${MASK_PREFIX}${value.slice(-4)}`;
}

/** Vrai si la valeur est un masque produit par `maskSecret` (à ne pas enregistrer). */
export function isMaskedSecret(value: string | null | undefined): boolean {
  return typeof value === 'string' && value.startsWith(MASK_PREFIX);
}

/** Champs de la config commerçant qui contiennent un secret. */
export const SECRET_CONFIG_FIELDS = ['waAccessToken', 'pawaPayToken'] as const;

type SecretField = (typeof SECRET_CONFIG_FIELDS)[number];

/** Copie de la config avec les secrets masqués (réponse API). */
export function maskConfigSecrets<T extends Record<SecretField, string | null>>(cfg: T): T {
  const copy: T = { ...cfg };
  for (const field of SECRET_CONFIG_FIELDS) {
    copy[field] = maskSecret(cfg[field]) as T[SecretField];
  }
  return copy;
}

/** Retire d'un payload de mise à jour les secrets qui sont encore des masques. */
export function dropMaskedSecrets<T extends Partial<Record<SecretField, string | null | undefined>>>(update: T): T {
  const copy: T = { ...update };
  for (const field of SECRET_CONFIG_FIELDS) {
    if (isMaskedSecret(copy[field])) delete copy[field];
  }
  return copy;
}
