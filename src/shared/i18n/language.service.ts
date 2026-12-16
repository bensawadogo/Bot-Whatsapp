/**
 * AfriBot — langue préférée du client (par numéro WhatsApp).
 *
 * Persistance : colonne `contact_preferences.language` (nullable).
 * Cache : champ `language` de la session Redis (30 min) — une seule lecture
 * base par session, puis plus aucune.
 * Défaut : langue par défaut du commerçant (`defaultLanguage`), sinon français.
 *
 * Toutes les fonctions sont « fail-safe » : une panne base / Redis ne bloque
 * jamais un message, on retombe sur la langue par défaut.
 * Utilisé par le ConversationRouter ; les modules métier lisent seulement la
 * session (session.language.ts, sans dépendance base).
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { configService } from '../config.service';
import { normalizePhone, redactPhone } from '../phone';
import { sessionManager, type ConversationState } from '../session';
import { DEFAULT_LANG, isLang, type Lang } from './index';
import { readSession } from './session.language';

/** Langue par défaut du commerçant (config dashboard), sinon français. */
export async function getDefaultLanguage(): Promise<Lang> {
  try {
    const cfg = await configService.getConfig();
    return isLang(cfg?.defaultLanguage) ? cfg.defaultLanguage : DEFAULT_LANG;
  } catch (err) {
    logger.warn(`Langue par défaut illisible : ${String(err)}`);
    return DEFAULT_LANG;
  }
}

/** Langue enregistrée en base pour ce numéro (null si aucune / erreur). */
export async function getStoredLanguage(phone: string): Promise<Lang | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  try {
    const pref = await prisma.contactPreference.findUnique({
      where: { phone: normalized },
      select: { language: true },
    });
    return isLang(pref?.language) ? pref.language : null;
  } catch (err) {
    logger.warn(`Lecture de la langue de ${redactPhone(normalized)} échouée : ${String(err)}`);
    return null;
  }
}

/**
 * Langue du client pour ce message : session (cache) → base → défaut
 * commerçant → français. Met la valeur trouvée en cache dans la session.
 * `session` évite une relecture Redis quand l'appelant l'a déjà.
 */
export async function resolveLanguage(phone: string, session?: ConversationState): Promise<Lang> {
  const current = session ?? (await readSession(phone));
  if (isLang(current?.language)) return current.language;
  const lang = (await getStoredLanguage(phone)) ?? (await getDefaultLanguage());
  try {
    await sessionManager.updateSession(phone, { language: lang });
  } catch (err) {
    logger.warn(`Mise en cache de la langue de ${redactPhone(phone)} échouée : ${String(err)}`);
  }
  return lang;
}

/** Enregistre le choix du client (base + session). La base peut échouer : la session suffit pour 30 min. */
export async function setLanguage(phone: string, lang: Lang): Promise<void> {
  const normalized = normalizePhone(phone);
  if (normalized) {
    try {
      await prisma.contactPreference.upsert({
        where: { phone: normalized },
        create: { phone: normalized, language: lang },
        update: { language: lang },
      });
    } catch (err) {
      logger.error(
        `Enregistrement de la langue de ${redactPhone(normalized)} échoué : ${String(err)}`,
      );
    }
  }
  await sessionManager.updateSession(phone, { language: lang });
  logger.info(`Langue ${lang} enregistrée pour ${redactPhone(phone)}`);
}
