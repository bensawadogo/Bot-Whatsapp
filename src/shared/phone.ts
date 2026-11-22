/**
 * AfriBot — normalisation des numéros WhatsApp (source unique).
 *
 * Format canonique : chiffres uniquement, indicatif pays inclus, sans « + »
 * ni suffixe JID (ex. « 221771234567 »). Toute comparaison de numéros
 * (commerçant, livreur, client) DOIT passer par ces fonctions.
 */

/** « +221 77 123 45 67 » / « 221771234567@s.whatsapp.net » → « 221771234567 ». */
export function normalizePhone(phone: string): string {
  return phone
    .trim()
    .replace(/@s\.whatsapp\.net$/, '')
    .replace(/\D/g, '');
}

/** Compare deux numéros après normalisation (false si l'un est vide). */
export function samePhone(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  const na = normalizePhone(a);
  return na.length > 0 && na === normalizePhone(b);
}

/** Masque un numéro pour les logs : « 221771234567 » → « 2217****567 ». */
export function redactPhone(phone: string): string {
  const n = normalizePhone(phone);
  if (n.length <= 7) return '****';
  return `${n.slice(0, 4)}****${n.slice(-3)}`;
}
