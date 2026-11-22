/**
 * AfriBot — conformité Meta : opt-out marketing (STOP / ARRÊT / DÉSABONNER).
 * Façade publique : meta.compliance.ts.
 */
import { logger } from '../config/logger';
import { prisma } from '../config/database';
import { foldAccents } from './meta.content';
import { normalizePhone, redactPhone } from './phone';

/** Mots-clés de désinscription marketing (message ENTIER, accents ignorés). */
const OPT_OUT_KEYWORDS: readonly string[] = ['stop', 'arret', 'desabonner', 'desinscrire', 'unsubscribe'];

// ---------------------------------------------------------------------------
// 5. Opt-out marketing (STOP / ARRÊT / DÉSABONNER)
// ---------------------------------------------------------------------------

/**
 * Le client s'est-il désinscrit du marketing ? Fail-safe : en cas d'erreur
 * base, on considère le contact DÉSINSCRIT (aucun marketing envoyé).
 */
export async function isMarketingOptedOut(customerPhone: string): Promise<boolean> {
  const phone = normalizePhone(customerPhone);
  try {
    const pref = await prisma.contactPreference.findUnique({
      where: { phone },
      select: { marketingOptOutAt: true },
    });
    return pref?.marketingOptOutAt != null;
  } catch (err) {
    logger.error(`isMarketingOptedOut(${redactPhone(phone)}) : ${String(err)}`);
    return true;
  }
}

/**
 * Traite un mot-clé de désinscription marketing. Si le message ENTIER est
 * STOP / ARRET / ARRÊT / DESABONNER (casse, accents et ponctuation ignorés),
 * l'opt-out est enregistré et la fonction renvoie true (message consommé :
 * l'appelant envoie l'accusé de réception). Sinon renvoie false.
 *
 * NB : seul le MARKETING est coupé — les messages de service liés à une
 * commande en cours restent autorisés (politique Meta).
 */
export async function handleOptOutKeyword(phone: string, text: string): Promise<boolean> {
  const keyword = foldAccents(text)
    .replace(/[^a-z\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!OPT_OUT_KEYWORDS.includes(keyword)) return false;

  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const now = new Date();
  const label = keyword.toUpperCase();
  await prisma.contactPreference.upsert({
    where: { phone: normalized },
    create: { phone: normalized, marketingOptOutAt: now, optOutKeyword: label },
    update: { marketingOptOutAt: now, optOutKeyword: label },
  });
  logger.info(`Opt-out marketing enregistré pour ${redactPhone(normalized)} (${label})`);
  return true;
}
