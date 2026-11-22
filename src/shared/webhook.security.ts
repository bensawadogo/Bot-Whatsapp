/**
 * AfriBot — webhooks : vérifications de sécurité (signature HMAC, token Meta).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';

import { config } from '../config/env';

/**
 * Validation de signature — header x-evolution-signature :
 * HMAC-SHA256 du corps BRUT avec le token webhook partagé.
 */
export function isValidSignature(rawBody: string, signature: string | undefined): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', config.evolution.waBusinessTokenWebhook)
    .update(rawBody)
    .digest('hex');
  try {
    return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  } catch {
    return false;
  }
}

/** Comparaison en temps constant (token de vérification Meta hub.verify_token). */
export function constantTimeCompare(a: string | undefined, b: string): boolean {
  if (a === undefined) return false;
  const maxLen = Math.max(a.length, b.length);
  const bufA = Buffer.from(a.padEnd(maxLen, '\0'), 'utf-8');
  const bufB = Buffer.from(b.padEnd(maxLen, '\0'), 'utf-8');
  const result = timingSafeEqual(bufA, bufB);
  return result && a.length === b.length;
}
