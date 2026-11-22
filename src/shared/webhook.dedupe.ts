/**
 * AfriBot — dédoublonnage des webhooks entrants.
 *
 * Evolution API / Meta peuvent rejouer le MÊME événement (réponse trop lente,
 * nouvel essai réseau). Sans protection, un message est traité deux fois :
 * double journal, double réponse au client, étape de conversation avancée deux fois.
 *
 * On réserve l'identifiant du message (`key.id`) dans Redis avec `SET NX EX` :
 * le premier arrivé traite, les suivants sont ignorés pendant 24 h.
 *
 * Choix de conception : si Redis est indisponible, on TRAITE le message
 * (fail-open). Mieux vaut un éventuel doublon qu'un message client perdu.
 */
import { config } from '../config/env';
import { logger } from '../config/logger';
import { redis } from '../config/redis';

/** Durée de mémorisation : couvre largement les politiques de retry de Meta. */
export const WEBHOOK_DEDUPE_TTL_SECONDS = 24 * 60 * 60;

function dedupeKey(messageId: string): string {
  return `${config.redis.prefix}webhook:msg:${messageId}`;
}

/**
 * Réserve le message. Retourne `true` si l'appelant doit le traiter (première
 * réception, ou Redis indisponible), `false` s'il s'agit d'un doublon.
 */
export async function claimIncomingMessage(messageId: string): Promise<boolean> {
  try {
    const result = await redis.set(dedupeKey(messageId), '1', 'EX', WEBHOOK_DEDUPE_TTL_SECONDS, 'NX');
    return result === 'OK';
  } catch (err) {
    logger.warn(`Dédoublonnage webhook indisponible (message traité quand même) : ${String(err)}`);
    return true;
  }
}

/**
 * Libère la réservation après un échec de traitement, pour qu'un nouvel essai
 * d'Evolution / Meta ne soit pas pris pour un doublon et perdu. Best effort.
 */
export async function releaseIncomingMessage(messageId: string): Promise<void> {
  try {
    await redis.del(dedupeKey(messageId));
  } catch (err) {
    logger.warn(`Libération du dédoublonnage webhook impossible : ${String(err)}`);
  }
}
