/**
 * AfriBot — messages client multilingues (Phase 6, étape 1).
 *
 * Langues : français (référence), mooré (`mos`), dioula (`dyu`).
 * Les textes mooré / dioula sont écrits par un locuteur natif ; tant qu'une
 * valeur est vide, `t()` renvoie le texte français (repli), jamais une
 * traduction automatique.
 */
import { dyu } from './dyu';
import { fr, type MessageCatalog, type MessageKey } from './fr';
import { mos } from './mos';

export type { MessageCatalog, MessageKey } from './fr';

/** Langues client prises en charge (codes ISO 639 : fr, mos = mooré, dyu = dioula). */
export const LANGS = ['fr', 'mos', 'dyu'] as const;
export type Lang = (typeof LANGS)[number];

/** Langue de repli : toujours complète. */
export const DEFAULT_LANG: Lang = 'fr';

/** Noms affichés dans le menu de choix (identiques dans toutes les langues). */
export const LANGUAGE_NAMES: Readonly<Record<Lang, string>> = {
  fr: 'Français',
  mos: 'Mooré',
  dyu: 'Dioula',
};

/** Ordre du menu « langue » : chiffre tapé → langue. */
export const LANGUAGE_MENU_ORDER: readonly Lang[] = ['fr', 'mos', 'dyu'];

export const CATALOGS: Readonly<Record<Lang, MessageCatalog>> = { fr, mos, dyu };

/** Garde de type : valeur stockée (session, base, config) → langue connue. */
export function isLang(value: unknown): value is Lang {
  return typeof value === 'string' && (LANGS as readonly string[]).includes(value);
}

/** Valeurs interpolées dans un message (`{nom}`). */
export type MessageVars = Readonly<Record<string, string | number>>;

/**
 * Message `key` dans la langue `lang`, avec interpolation `{placeholder}`.
 * Repli sur le français si la traduction est vide ou la langue inconnue.
 * Un placeholder sans valeur fournie est laissé tel quel.
 */
export function t(
  lang: Lang | string | null | undefined,
  key: MessageKey,
  vars?: MessageVars,
): string {
  const catalog = isLang(lang) ? CATALOGS[lang] : CATALOGS[DEFAULT_LANG];
  const translated = catalog[key];
  const template = translated !== undefined && translated.trim() !== '' ? translated : fr[key];
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (match, name: string) => {
    const value = vars[name];
    return value === undefined ? match : String(value);
  });
}

/** Texte du menu « langue » (titre traduit + noms numérotés). */
export function languageMenu(lang: Lang): string {
  const lines = LANGUAGE_MENU_ORDER.map((code, i) => `${i + 1}. ${LANGUAGE_NAMES[code]}`);
  return [t(lang, 'language.menu'), '', ...lines].join('\n');
}

/** Chiffre tapé dans le menu « langue » → langue (null si hors menu). */
export function languageFromChoice(normalized: string): Lang | null {
  if (!/^\d$/.test(normalized)) return null;
  return LANGUAGE_MENU_ORDER[Number(normalized) - 1] ?? null;
}
