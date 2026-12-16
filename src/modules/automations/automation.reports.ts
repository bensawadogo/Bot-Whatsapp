/**
 * AfriBot — automatisations n8n : rapports commerçant et alerte stock bas.
 *
 * Les textes sont construits ICI (et non dans n8n) : un seul endroit à
 * tester, et n8n n'a besoin d'aucune expression complexe. L'envoi WhatsApp
 * passe par `messageSender` (garde-fous Meta du bot) vers le numéro de
 * notification du commerçant — un destinataire INTERNE (pas de fenêtre 24 h).
 */
import { createHash } from 'crypto';

import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { redis } from '../../config/redis';
import { configService } from '../../shared/config.service';
import { formatPrice } from '../../shared/format';
import { messageSender } from '../../shared/sender';
import { StatsService } from '../dashboard/stats.service';
import type { DailyStats, WeeklyRevenue } from '../dashboard/dashboard.types';

const statsService = new StatsService();

/** Une alerte stock bas identique n'est renvoyée qu'après ce délai (24 h). */
export const LOW_STOCK_ALERT_TTL_SECONDS = 24 * 60 * 60;

/** Nombre maximal de produits listés dans le texte d'alerte (lisible sur 2G). */
const LOW_STOCK_TEXT_MAX_ITEMS = 15;

/** Rapport du jour (GET /api/n8n/reports/daily). */
export interface DailyReport extends DailyStats {
  lowStockThreshold: number;
  lowStockCount: number;
  /** Message WhatsApp prêt à envoyer au commerçant. */
  text: string;
}

/** Rapport des 7 derniers jours (GET /api/n8n/reports/weekly). */
export interface WeeklyReport {
  from: string;
  to: string;
  days: WeeklyRevenue[];
  ordersCount: number;
  revenue: number;
  revenueFormatted: string;
  text: string;
}

/** Produit sous le seuil (vue réduite : pas d'image ni de description). */
export interface LowStockItem {
  id: string;
  name: string;
  stock: number;
}

/** Rapport stock bas (GET /api/n8n/stock/low). */
export interface LowStockReport {
  threshold: number;
  count: number;
  products: LowStockItem[];
  text: string;
}

/** Résultat d'un envoi au commerçant. */
export type MerchantSendStatus = 'envoye' | 'aucun_numero' | 'bloque';

/** « 2026-12-15 » → « 15/12/2026 ». */
function frDate(iso: string): string {
  const [year, month, day] = iso.split('-');
  return `${day}/${month}/${year}`;
}

/** Rapport du jour + nombre de produits sous le seuil. */
export async function buildDailyReport(now: Date, threshold: number = config.n8n.lowStockThreshold): Promise<DailyReport> {
  const [stats, lowStock] = await Promise.all([
    statsService.getDailyStats(now),
    statsService.getLowStockProducts(threshold),
  ]);
  const text = [
    `📊 Rapport du jour — ${config.merchant.name}`,
    `📅 ${frDate(stats.date)}`,
    `🛒 Commandes : ${stats.ordersCount}`,
    `💰 Encaissé : ${stats.revenueFormatted}`,
    `👥 Clients : ${stats.uniqueCustomers}`,
    `📦 Stock bas (≤ ${threshold}) : ${lowStock.length} produit(s)`,
  ].join('\n');
  return { ...stats, lowStockThreshold: threshold, lowStockCount: lowStock.length, text };
}

/** Rapport des 7 derniers jours (totaux + meilleur jour + détail par jour). */
export async function buildWeeklyReport(): Promise<WeeklyReport> {
  const days = await statsService.getWeeklyRevenue();
  const ordersCount = days.reduce((sum, d) => sum + d.ordersCount, 0);
  const revenue = days.reduce((sum, d) => sum + d.revenue, 0);
  const from = days[0]?.date ?? '';
  const to = days[days.length - 1]?.date ?? '';
  const best = days.reduce<WeeklyRevenue | undefined>(
    (acc, d) => (d.revenue > 0 && (acc === undefined || d.revenue > acc.revenue) ? d : acc),
    undefined,
  );

  const lines = [
    `📈 Rapport hebdomadaire — ${config.merchant.name}`,
    from && to ? `📅 Du ${frDate(from)} au ${frDate(to)}` : '📅 7 derniers jours',
    `🛒 Commandes : ${ordersCount}`,
    `💰 Encaissé : ${formatPrice(revenue)}`,
  ];
  if (best) lines.push(`🏆 Meilleur jour : ${frDate(best.date)} (${best.revenueFormatted})`);
  lines.push('', ...days.map((d) => `• ${frDate(d.date).slice(0, 5)} : ${d.ordersCount} cmd · ${d.revenueFormatted}`));

  return { from, to, days, ordersCount, revenue, revenueFormatted: formatPrice(revenue), text: lines.join('\n') };
}

/** Produits actifs dont le stock est <= seuil (du plus critique au moins critique). */
export async function buildLowStockReport(threshold: number = config.n8n.lowStockThreshold): Promise<LowStockReport> {
  const rows = await statsService.getLowStockProducts(threshold);
  const products = rows.map((p) => ({ id: p.id, name: p.name, stock: p.stock }));
  const shown = products.slice(0, LOW_STOCK_TEXT_MAX_ITEMS);
  const lines = [
    `🚨 Stock bas (≤ ${threshold}) — ${products.length} produit(s) à réapprovisionner :`,
    ...shown.map((p) => `• ${p.name} : ${p.stock === 0 ? 'RUPTURE' : `${p.stock} restant(s)`}`),
  ];
  if (products.length > shown.length) lines.push(`… et ${products.length - shown.length} autre(s) (voir le dashboard)`);
  return { threshold, count: products.length, products, text: lines.join('\n') };
}

/**
 * Envoie `text` au numéro de notification du commerçant (dashboard, sinon
 * MERCHANT_PHONE). Les erreurs réseau remontent à l'appelant (→ 502).
 */
export async function sendToMerchant(text: string): Promise<MerchantSendStatus> {
  const phone = await configService.getNotifyPhone();
  if (!phone) {
    logger.warn('Automatisation n8n : aucun numéro commerçant configuré — rapport non envoyé');
    return 'aucun_numero';
  }
  return (await messageSender.trySendText(phone, text)) ? 'envoye' : 'bloque';
}

/** Résultat de l'alerte stock bas. */
export interface LowStockAlertResult extends LowStockReport {
  sent: boolean;
  reason: 'envoye' | 'aucun_produit' | 'deja_signale' | 'aucun_numero' | 'bloque';
}

/** Empreinte de la situation (produits + stocks) : une alerte identique n'est pas répétée. */
function lowStockFingerprintKey(report: LowStockReport): string {
  const fingerprint = report.products.map((p) => `${p.id}:${p.stock}`).join('|');
  const digest = createHash('sha256').update(`${report.threshold}#${fingerprint}`).digest('hex').slice(0, 32);
  return `${config.redis.prefix}n8n:low-stock:${digest}`;
}

/**
 * Alerte stock bas : n'envoie rien s'il n'y a aucun produit sous le seuil, ni
 * si la MÊME situation a déjà été signalée dans les 24 h (n8n peut donc
 * appeler toutes les heures sans spammer le commerçant). Redis indisponible →
 * l'alerte part quand même (message interne, mieux vaut un doublon qu'un oubli).
 */
export async function sendLowStockAlert(
  threshold: number = config.n8n.lowStockThreshold,
): Promise<LowStockAlertResult> {
  const report = await buildLowStockReport(threshold);
  if (report.count === 0) return { ...report, sent: false, reason: 'aucun_produit' };

  const key = lowStockFingerprintKey(report);
  let claimed = true;
  try {
    claimed = (await redis.set(key, '1', 'EX', LOW_STOCK_ALERT_TTL_SECONDS, 'NX')) === 'OK';
  } catch (err) {
    logger.warn(`Alerte stock bas : déduplication indisponible (${String(err)}) — envoi quand même`);
  }
  if (!claimed) return { ...report, sent: false, reason: 'deja_signale' };

  let status: MerchantSendStatus;
  try {
    status = await sendToMerchant(report.text);
  } catch (err) {
    await releaseKey(key);
    throw err;
  }
  if (status !== 'envoye') await releaseKey(key);
  return { ...report, sent: status === 'envoye', reason: status };
}

/** Libère l'empreinte (envoi raté) : le prochain passage n8n réessaiera. */
async function releaseKey(key: string): Promise<void> {
  try {
    await redis.del(key);
  } catch (err) {
    logger.warn(`Alerte stock bas : empreinte non libérée (${String(err)})`);
  }
}
