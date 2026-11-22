/**
 * AfriBot — rétention des journaux de conversation (RGPD / minimisation).
 *
 * `conversation_logs` contient le TEXTE des messages (données personnelles)
 * mais sert aussi de preuve de conformité Meta : « le client nous a écrit »
 * (opt-in) et « dernier message client » (fenêtre de 24 h).
 *
 * Politique : passé `retentionDays`, on EFFACE UNIQUEMENT le contenu (`text`
 * → NULL). La ligne (numéro, sens, date, type, blocage) est conservée : la
 * preuve d'opt-in et le ciblage des campagnes continuent de fonctionner.
 *
 * Le job est désactivé quand `retentionDays` vaut 0.
 */
import { prisma } from '../config/database';
import { logger } from '../config/logger';

/** Intervalle entre deux passages (24 h). */
export const RETENTION_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Délai avant le premier passage après le démarrage (évite la charge au boot). */
const FIRST_RUN_DELAY_MS = 60_000;

/**
 * Efface le texte des messages de plus de `retentionDays` jours.
 * @returns le nombre de lignes expurgées (0 si la rétention est désactivée).
 */
export async function purgeConversationText(retentionDays: number): Promise<number> {
  if (!Number.isFinite(retentionDays) || retentionDays <= 0) return 0;
  const cutoff = new Date(Date.now() - retentionDays * 86_400_000);
  const { count } = await prisma.conversationLog.updateMany({
    where: { createdAt: { lt: cutoff }, text: { not: null } },
    data: { text: null },
  });
  if (count > 0) {
    logger.info(`Rétention : texte de ${count} message(s) de plus de ${retentionDays} j effacé`);
  }
  return count;
}

/**
 * Lance la purge périodique. Timers `unref()` (n'empêchent pas l'arrêt), pas de
 * passage concurrent. Retourne la fonction d'arrêt (no-op si désactivé).
 */
export function startConversationRetentionJob(
  retentionDays: number,
  intervalMs: number = RETENTION_INTERVAL_MS,
  firstRunDelayMs: number = FIRST_RUN_DELAY_MS,
): () => void {
  if (retentionDays <= 0) {
    logger.info('Rétention des conversations désactivée (CONVERSATION_TEXT_RETENTION_DAYS=0)');
    return () => undefined;
  }

  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    void purgeConversationText(retentionDays)
      .catch((err: unknown) => {
        logger.error(`Job de rétention des conversations en échec : ${String(err)}`);
      })
      .finally(() => {
        running = false;
      });
  };

  const first = setTimeout(tick, firstRunDelayMs);
  first.unref();
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
