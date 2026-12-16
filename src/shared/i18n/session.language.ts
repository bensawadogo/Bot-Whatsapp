/**
 * AfriBot — langue du client lue dans la session Redis, SANS accès base.
 *
 * Le ConversationRouter résout la langue (base → défaut commerçant) et la met
 * en cache dans la session à chaque message entrant (language.service.ts) :
 * les modules métier appelés ensuite (catalogue, commande...) n'ont qu'à la
 * lire ici. Repli sur le français si la session est absente ou ne la connaît
 * pas (ex. envoi hors conversation).
 */
import { sessionManager, type ConversationState } from '../session';
import { DEFAULT_LANG, isLang, type Lang } from './index';

/** Lecture de session tolérante (Redis indisponible → undefined). */
export async function readSession(phone: string): Promise<ConversationState | undefined> {
  try {
    return await sessionManager.getSession(phone);
  } catch {
    return undefined;
  }
}

/** Langue en cache dans la session du client (français par défaut). */
export async function getSessionLanguage(phone: string): Promise<Lang> {
  const session = await readSession(phone);
  return isLang(session?.language) ? session.language : DEFAULT_LANG;
}
