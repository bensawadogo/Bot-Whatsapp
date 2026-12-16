/**
 * AfriBot — expiration des commandes Mobile Money abandonnées.
 *
 * Une commande Mobile Money est créée PENDING et décrémente le stock tout de
 * suite. Si le client ne paie jamais, le stock resterait bloqué : ce job
 * annule les commandes PENDING trop anciennes et restaure leur stock
 * (cancelOrderAndRestock, compare-and-set sur PENDING : une commande payée
 * entre-temps n'est jamais touchée).
 *
 * Non branché automatiquement : l'appelant (index.ts) lance
 * `startOrderExpiryJob()` et appelle la fonction `stop` retournée à l'arrêt.
 */
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { cancelOrderAndRestock } from './order.service';
import { OrderStatus } from './order.types';

/** Nombre maximal de commandes traitées par passage (borne la charge DB). */
const BATCH_SIZE = 100;
/** Âge par défaut au-delà duquel une commande Mobile Money PENDING expire. */
export const DEFAULT_PENDING_MAX_AGE_MINUTES = 60;
/** Intervalle par défaut entre deux passages du job. */
export const DEFAULT_EXPIRY_INTERVAL_MS = 5 * 60 * 1000;

/**
 * Marque la commande comme annulée PAR EXPIRATION (`expiredAt`) : c'est ce qui
 * la rend éligible à la relance « commande abandonnée » (n8n), contrairement à
 * une annulation demandée par le client ou le commerçant. Best-effort : un
 * échec n'annule pas l'expiration (la commande ne sera simplement pas relancée).
 */
async function markExpired(id: string): Promise<void> {
  try {
    await prisma.order.updateMany({
      where: { id, status: 'CANCELLED', expiredAt: null },
      data: { expiredAt: new Date() },
    });
  } catch (err) {
    logger.warn(`Commande ${id} expirée mais non marquée (pas de relance possible) : ${String(err)}`);
  }
}

/**
 * Annule (avec restauration du stock) les commandes Mobile Money PENDING
 * créées il y a plus de `maxAgeMinutes`. Retourne le nombre effectivement
 * annulé. Une erreur sur une commande n'interrompt pas le lot.
 */
export async function expireStalePendingOrders(maxAgeMinutes: number): Promise<number> {
  const cutoff = new Date(Date.now() - Math.max(0, maxAgeMinutes) * 60_000);
  const stale = await prisma.order.findMany({
    where: { status: 'PENDING', paymentMethod: 'MOBILE_MONEY', createdAt: { lt: cutoff } },
    select: { id: true },
    orderBy: { createdAt: 'asc' },
    take: BATCH_SIZE,
  });

  let expired = 0;
  for (const { id } of stale) {
    try {
      if (await cancelOrderAndRestock(id, [OrderStatus.PENDING])) {
        expired++;
        await markExpired(id);
      }
    } catch (err) {
      logger.error(`Expiration de la commande ${id} échouée : ${String(err)}`);
    }
  }
  if (expired > 0) {
    logger.info(`${expired} commande(s) Mobile Money PENDING expirée(s) (> ${maxAgeMinutes} min) — stock restauré`);
  }
  return expired;
}

/**
 * Lance le job périodique d'expiration. Le timer est `unref()` (n'empêche pas
 * l'arrêt du process) et un passage ne démarre jamais si le précédent tourne
 * encore. Retourne la fonction d'arrêt.
 */
export function startOrderExpiryJob(
  intervalMs: number = DEFAULT_EXPIRY_INTERVAL_MS,
  maxAgeMinutes: number = DEFAULT_PENDING_MAX_AGE_MINUTES,
): () => void {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    void expireStalePendingOrders(maxAgeMinutes)
      .catch((err: unknown) => {
        logger.error(`Job d'expiration des commandes en échec : ${String(err)}`);
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
