/**
 * AfriBot — formatage des valeurs (fonctions pures, testables unitairement).
 */

/** Formate un prix entier en "1 500 FCFA" (espaces milliers, devise XOF). */
export function formatPrice(price: number): string {
  return `${groupThousands(Math.round(price))} FCFA`;
}

/** 1500 → « 1 500 » (groupes de 3 chiffres, signe conservé) — linéaire, sans regex. */
function groupThousands(value: number): string {
  const digits = String(Math.abs(value));
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return (value < 0 ? '-' : '') + groups.join(' ');
}

/** Formate un horodatage au format JJ/MM HH:mm (jour/mois). */
export function formatTimestamp(ts: number | Date): string {
  const date = ts instanceof Date ? ts : new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${pad(date.getDate())}/${pad(date.getMonth() + 1)} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Longueur de la référence courte d'une commande affichée sur WhatsApp. */
export const SHORT_REF_LENGTH = 8;

/** Référence courte d'une commande (8 premiers caractères de l'id). */
export function shortRef(orderId: string): string {
  return orderId.slice(0, SHORT_REF_LENGTH);
}
