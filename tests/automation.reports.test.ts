/**
 * Rapports commerçant et alerte stock bas (automation.reports.ts) — textes,
 * totaux, seuil, déduplication 24 h de l'alerte, envoi via messageSender au
 * numéro de notification. StatsService, Redis, config et sender sont mockés.
 */
const mockStats = {
  getDailyStats: jest.fn(),
  getWeeklyRevenue: jest.fn(),
  getLowStockProducts: jest.fn(),
};

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/dashboard/stats.service', () => ({
  StatsService: jest.fn().mockImplementation(() => mockStats),
}));
jest.mock('../src/config/redis', () => ({ redis: { set: jest.fn(), del: jest.fn() } }));
jest.mock('../src/shared/config.service', () => ({ configService: { getNotifyPhone: jest.fn() } }));
jest.mock('../src/shared/sender', () => ({ messageSender: { trySendText: jest.fn() } }));

import { config } from '../src/config/env';
import { redis } from '../src/config/redis';
import { configService } from '../src/shared/config.service';
import { messageSender } from '../src/shared/sender';
import {
  LOW_STOCK_ALERT_TTL_SECONDS,
  buildDailyReport,
  buildLowStockReport,
  buildWeeklyReport,
  sendLowStockAlert,
  sendToMerchant,
} from '../src/modules/automations/automation.reports';

const redisMock = redis as unknown as { set: jest.Mock; del: jest.Mock };
const notifyPhone = configService.getNotifyPhone as jest.Mock;
const trySendText = messageSender.trySendText as jest.Mock;

const product = (id: string, name: string, stock: number): Record<string, unknown> => ({
  id,
  name,
  stock,
  price: 1000,
  imageUrl: '',
  category: 'x',
  description: '',
  isActive: true,
});

beforeEach(() => {
  for (const fn of Object.values(mockStats)) fn.mockReset();
  redisMock.set.mockReset().mockResolvedValue('OK');
  redisMock.del.mockReset().mockResolvedValue(1);
  notifyPhone.mockReset().mockResolvedValue('22670000000');
  trySendText.mockReset().mockResolvedValue(true);
});

describe('buildDailyReport', () => {
  it('stats du jour + nombre de produits sous le seuil + texte lisible', async () => {
    mockStats.getDailyStats.mockResolvedValue({
      date: '2026-12-15',
      ordersCount: 4,
      revenue: 15000,
      uniqueCustomers: 3,
      revenueFormatted: '15 000 FCFA',
    });
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);
    const now = new Date('2026-12-15T21:00:00Z');

    const report = await buildDailyReport(now, 7);

    expect(mockStats.getDailyStats).toHaveBeenCalledWith(now);
    expect(mockStats.getLowStockProducts).toHaveBeenCalledWith(7);
    expect(report).toMatchObject({ ordersCount: 4, revenue: 15000, lowStockThreshold: 7, lowStockCount: 1 });
    expect(report.text).toContain('15/12/2026');
    expect(report.text).toContain('🛒 Commandes : 4');
    expect(report.text).toContain('💰 Encaissé : 15 000 FCFA');
    expect(report.text).toContain('Stock bas (≤ 7) : 1 produit(s)');
    expect(report.text).toContain(config.merchant.name);
  });

  it('seuil par défaut = LOW_STOCK_THRESHOLD', async () => {
    mockStats.getDailyStats.mockResolvedValue({ date: '2026-12-15', ordersCount: 0, revenue: 0, uniqueCustomers: 0, revenueFormatted: '0 FCFA' });
    mockStats.getLowStockProducts.mockResolvedValue([]);
    await buildDailyReport(new Date());
    expect(mockStats.getLowStockProducts).toHaveBeenCalledWith(config.n8n.lowStockThreshold);
  });
});

describe('buildWeeklyReport', () => {
  const day = (date: string, ordersCount: number, revenue: number): Record<string, unknown> => ({
    date,
    ordersCount,
    revenue,
    revenueFormatted: `${revenue} FCFA`,
  });

  it('totaux sur 7 jours, meilleur jour, détail par jour', async () => {
    mockStats.getWeeklyRevenue.mockResolvedValue([
      day('2026-12-09', 1, 1000),
      day('2026-12-10', 0, 0),
      day('2026-12-11', 3, 9000),
      day('2026-12-12', 2, 4000),
      day('2026-12-13', 0, 0),
      day('2026-12-14', 1, 2000),
      day('2026-12-15', 2, 3000),
    ]);

    const report = await buildWeeklyReport();

    expect(report).toMatchObject({
      from: '2026-12-09',
      to: '2026-12-15',
      ordersCount: 9,
      revenue: 19000,
      revenueFormatted: '19 000 FCFA',
    });
    expect(report.days).toHaveLength(7);
    expect(report.text).toContain('Du 09/12/2026 au 15/12/2026');
    expect(report.text).toContain('🏆 Meilleur jour : 11/12/2026 (9000 FCFA)');
    expect(report.text).toContain('• 11/12 : 3 cmd · 9000 FCFA');
  });

  it('semaine sans vente : pas de « meilleur jour »', async () => {
    mockStats.getWeeklyRevenue.mockResolvedValue([day('2026-12-15', 0, 0)]);
    const report = await buildWeeklyReport();
    expect(report.revenue).toBe(0);
    expect(report.text).not.toContain('Meilleur jour');
  });
});

describe('buildLowStockReport', () => {
  it('vue réduite des produits (ni image ni description), rupture signalée', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 0), product('p2', 'Huile', 3)]);

    const report = await buildLowStockReport(5);

    expect(report).toMatchObject({
      threshold: 5,
      count: 2,
      products: [
        { id: 'p1', name: 'Riz', stock: 0 },
        { id: 'p2', name: 'Huile', stock: 3 },
      ],
    });
    expect(report.text).toContain('• Riz : RUPTURE');
    expect(report.text).toContain('• Huile : 3 restant(s)');
  });

  it('au-delà de 15 produits, le texte renvoie au dashboard', async () => {
    mockStats.getLowStockProducts.mockResolvedValue(
      Array.from({ length: 18 }, (_v, i) => product(`p${i}`, `Produit ${i}`, 1)),
    );
    const report = await buildLowStockReport(5);
    expect(report.count).toBe(18);
    expect(report.text).toContain('… et 3 autre(s)');
  });
});

describe('sendToMerchant', () => {
  it('envoie au numéro de notification via messageSender (garde-fous du bot)', async () => {
    expect(await sendToMerchant('Bonjour')).toBe('envoye');
    expect(trySendText).toHaveBeenCalledWith('22670000000', 'Bonjour');
  });

  it('aucun numéro configuré → aucun_numero, rien envoyé', async () => {
    notifyPhone.mockResolvedValue(null);
    expect(await sendToMerchant('Bonjour')).toBe('aucun_numero');
    expect(trySendText).not.toHaveBeenCalled();
  });

  it('refus d’un garde-fou → bloque', async () => {
    trySendText.mockResolvedValue(false);
    expect(await sendToMerchant('Bonjour')).toBe('bloque');
  });
});

describe('sendLowStockAlert', () => {
  it('aucun produit sous le seuil → rien envoyé, pas de déduplication consommée', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([]);
    expect(await sendLowStockAlert(5)).toMatchObject({ sent: false, reason: 'aucun_produit', count: 0 });
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(trySendText).not.toHaveBeenCalled();
  });

  it('nouvelle situation → réserve l’empreinte 24 h (NX) puis envoie', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);

    const result = await sendLowStockAlert(5);

    expect(result).toMatchObject({ sent: true, reason: 'envoye', count: 1 });
    expect(redisMock.set).toHaveBeenCalledWith(
      expect.stringMatching(/^afribot:n8n:low-stock:[0-9a-f]{32}$/),
      '1',
      'EX',
      LOW_STOCK_ALERT_TTL_SECONDS,
      'NX',
    );
    expect(trySendText).toHaveBeenCalledWith('22670000000', expect.stringContaining('Riz'));
  });

  it('même situation déjà signalée (< 24 h) → deja_signale, rien envoyé', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);
    redisMock.set.mockResolvedValue(null);
    expect(await sendLowStockAlert(5)).toMatchObject({ sent: false, reason: 'deja_signale' });
    expect(trySendText).not.toHaveBeenCalled();
  });

  it('stock qui baisse encore = nouvelle empreinte (nouvelle alerte)', async () => {
    mockStats.getLowStockProducts.mockResolvedValueOnce([product('p1', 'Riz', 2)]);
    await sendLowStockAlert(5);
    mockStats.getLowStockProducts.mockResolvedValueOnce([product('p1', 'Riz', 1)]);
    await sendLowStockAlert(5);
    const [first, second] = redisMock.set.mock.calls.map((c) => c[0]);
    expect(first).not.toBe(second);
  });

  it('Redis indisponible → l’alerte part quand même (message interne)', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);
    redisMock.set.mockRejectedValue(new Error('ECONNREFUSED'));
    expect(await sendLowStockAlert(5)).toMatchObject({ sent: true, reason: 'envoye' });
  });

  it('envoi refusé ou en erreur → empreinte libérée (le prochain passage réessaie)', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);
    trySendText.mockResolvedValueOnce(false);
    expect(await sendLowStockAlert(5)).toMatchObject({ sent: false, reason: 'bloque' });
    expect(redisMock.del).toHaveBeenCalledTimes(1);

    trySendText.mockRejectedValueOnce(new Error('timeout'));
    await expect(sendLowStockAlert(5)).rejects.toThrow('timeout');
    expect(redisMock.del).toHaveBeenCalledTimes(2);
  });

  it('aucun numéro commerçant → aucun_numero, empreinte libérée', async () => {
    mockStats.getLowStockProducts.mockResolvedValue([product('p1', 'Riz', 2)]);
    notifyPhone.mockResolvedValue(null);
    expect(await sendLowStockAlert(5)).toMatchObject({ sent: false, reason: 'aucun_numero' });
    expect(redisMock.del).toHaveBeenCalledTimes(1);
  });
});
