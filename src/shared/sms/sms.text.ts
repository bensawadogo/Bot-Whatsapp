/**
 * AfriBot — mise en forme d'un message WhatsApp pour un SMS de relais.
 *
 * Un SMS « GSM-7 » tient en 160 caractères ; un seul caractère hors de
 * l'alphabet GSM (emoji, « ê », « ç », guillemets typographiques…) fait
 * basculer tout le message en UCS-2 (70 caractères par segment) et
 * multiplie le coût. On produit donc un texte :
 *  - sans emoji ni mise en forme WhatsApp (*gras*, ~barré~, `code`) ;
 *  - sans lien (un lien dans un SMS transactionnel ressemble à du phishing,
 *    et beaucoup d'opérateurs africains filtrent les SMS qui en contiennent) ;
 *  - limité à l'alphabet GSM-7 de base (accents hors GSM translittérés) ;
 *  - sur une seule ligne, tronqué proprement à 160 caractères.
 */

/** Longueur d'un SMS GSM-7 en un seul segment. */
export const SMS_MAX_LENGTH = 160;

/** Alphabet GSM 03.38 de base (hors table d'extension, qui coûte 2 caractères). */
const GSM_BASIC =
  '@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !"#¤%&\'()*+,-./0123456789:;<=>?' +
  '¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑÜ§¿abcdefghijklmnopqrstuvwxyzäöñüà';
const GSM_SET = new Set(GSM_BASIC);

/** Remplacements explicites (ponctuation typographique, ligatures, symboles). */
const REPLACEMENTS: ReadonlyMap<string, string> = new Map([
  ['‘', "'"],
  ['’', "'"],
  ['‚', "'"],
  ['“', '"'],
  ['”', '"'],
  ['„', '"'],
  ['«', '"'],
  ['»', '"'],
  ['–', '-'],
  ['—', '-'],
  ['…', '...'],
  [' ', ' '],
  [' ', ' '],
  ['œ', 'oe'],
  ['Œ', 'OE'],
  ['€', 'EUR'],
  ['[', '('],
  [']', ')'],
  ['{', '('],
  ['}', ')'],
  ['|', '/'],
  ['~', ''],
  ['^', ''],
  ['\\', '/'],
  ['`', ''],
  ['*', ''],
]);

const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+/gi;

/** Translittère un caractère vers l'alphabet GSM de base ('' si impossible). */
function toGsmChar(char: string): string {
  // Les remplacements passent AVANT l'alphabet : « * » (gras WhatsApp) est
  // un caractère GSM mais doit disparaître.
  const replacement = REPLACEMENTS.get(char);
  if (replacement !== undefined) return replacement;
  if (GSM_SET.has(char)) return char;
  // « ê » → « e », « ç » → « c »… ; un emoji ou un idéogramme disparaît.
  const folded = char.normalize('NFD').replace(/\p{M}/gu, '');
  return [...folded].every((c) => GSM_SET.has(c)) ? folded : '';
}

/** Tronque sur une limite de mot (si possible) et termine par « ... ». */
function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const room = Math.max(0, maxLength - 3);
  const cut = text.slice(0, room);
  const lastSpace = cut.lastIndexOf(' ');
  const base = lastSpace >= room * 0.6 ? cut.slice(0, lastSpace) : cut;
  return `${base.replace(/[\s.,;:!?-]+$/, '')}...`;
}

/**
 * Convertit un message WhatsApp en texte SMS GSM-7 d'au plus `maxLength`
 * caractères, préfixé (ex. nom de la boutique) pour que le client sache qui
 * écrit : le numéro d'expéditeur d'un SMS n'est pas celui du WhatsApp.
 */
export function toSmsText(
  text: string,
  options: { prefix?: string | undefined; maxLength?: number | undefined } = {},
): string {
  const maxLength = options.maxLength ?? SMS_MAX_LENGTH;
  const clean = (value: string): string =>
    [...value.replace(URL_PATTERN, ' ').replace(/«\s*/g, '«').replace(/\s*»/g, '»')]
      .map(toGsmChar)
      .join('')
      .replace(/\s+/g, ' ')
      .replace(/\s+([.,;:!?)])/g, '$1')
      .replace(/^[\s.,;:!?-]+/, '')
      .trim();

  const body = clean(text);
  const prefix = options.prefix === undefined ? '' : clean(options.prefix);
  const full = prefix.length > 0 ? `${prefix}: ${body}` : body;
  return truncate(full, maxLength);
}

/** Vrai si le texte ne contient que des caractères GSM-7 de base. */
export function isGsm7(text: string): boolean {
  return [...text].every((c) => GSM_SET.has(c));
}
