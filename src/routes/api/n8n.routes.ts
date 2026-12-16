/**
 * @file n8n.routes.ts
 * @description API des automatisations n8n (Phase 4) — clé MACHINE dédiée.
 *
 * Authentification : en-tête `X-AfriBot-Api-Key` = AFRIBOT_N8N_API_KEY
 * (voir src/shared/n8n.auth.ts). Clé non configurée → 503 (désactivé).
 * L'auth est posée ROUTE PAR ROUTE (jamais `router.use`) : une URL inconnue
 * reste un 404 « Route introuvable » — le test des workflows s'en sert pour
 * vérifier que chaque URL appelée par n8n existe vraiment.
 *
 * Tout envoi WhatsApp passe par AfriBot (garde-fous Meta) — n8n ne parle
 * jamais à Evolution API.
 *
 *   GET  /api/n8n/reports/daily                  rapport du jour (aperçu)
 *   POST /api/n8n/reports/daily/send             … envoyé au commerçant
 *   GET  /api/n8n/reports/weekly                 rapport 7 jours (aperçu)
 *   POST /api/n8n/reports/weekly/send            … envoyé au commerçant
 *   GET  /api/n8n/stock/low?threshold=5          produits sous le seuil
 *   POST /api/n8n/stock/low/alert?threshold=5    alerte (dédupliquée 24 h)
 *   GET  /api/n8n/orders/abandoned               commandes à relancer (≥ 24 h)
 *   POST /api/n8n/orders/:id/follow-up           relance (au plus une)
 *   GET  /api/n8n/broadcast/audience             taille de l'audience opt-in
 *   GET  /api/n8n/campaigns/due                  campagnes planifiées échues
 *   POST /api/n8n/campaigns/:id/launch           lancement d'une campagne planifiée
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { n8nAuth } from '../../shared/n8n.auth';
import {
  buildDailyReport,
  buildLowStockReport,
  buildWeeklyReport,
  sendLowStockAlert,
  sendToMerchant,
} from '../../modules/automations/automation.reports';
import {
  DEFAULT_FOLLOWUP_MAX_AGE_DAYS,
  MIN_FOLLOWUP_HOURS,
  followUpOrder,
  listAbandonedOrders,
} from '../../modules/automations/automation.followup';
import {
  getBroadcastAudience,
  launchDueCampaign,
  listDueCampaigns,
} from '../../modules/automations/automation.broadcast';

export const n8nRouter = Router();
const auth = n8nAuth();

/** Entier de query borné (la valeur absente prend `fallback`). */
const intParam = (fallback: number, min: number, max: number): z.ZodDefault<z.ZodCoercedNumber> =>
  z.coerce.number().int().min(min).max(max).default(fallback);

const thresholdQuery = z.object({ threshold: intParam(config.n8n.lowStockThreshold, 0, 1000) });

const abandonedQuery = z.object({
  olderThanHours: intParam(MIN_FOLLOWUP_HOURS, MIN_FOLLOWUP_HOURS, 168),
  maxAgeDays: intParam(DEFAULT_FOLLOWUP_MAX_AGE_DAYS, 1, 30),
  limit: intParam(50, 1, 100),
});

const audienceQuery = z.object({
  segment: z.enum(['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW']).default('ALL'),
  windowOnly: z.enum(['true', 'false']).default('false'),
});

/** Identifiant de ressource (uuid Prisma) — refuse les valeurs exotiques. */
const idParam = z.string().regex(/^[A-Za-z0-9-]{1,64}$/);

function badRequest(res: Response, error: z.ZodError): void {
  res.status(400).json({
    success: false,
    error: 'Paramètres invalides',
    details: error.issues.map((i) => `${i.path.join('.')} : ${i.message}`),
  });
}

/** Exécute un handler, erreurs → 500 (ou 502 pour un envoi) sans fuite de détail. */
function handle(
  label: string,
  fn: (req: Request, res: Response) => Promise<void>,
  errorStatus: 500 | 502 = 500,
): (req: Request, res: Response) => Promise<void> {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await fn(req, res);
    } catch (err) {
      logger.error(`[api/n8n] ${label} : ${String(err)}`);
      if (!res.headersSent) {
        res.status(errorStatus).json({
          success: false,
          error: errorStatus === 502 ? 'Envoi WhatsApp impossible' : 'Erreur interne',
        });
      }
    }
  };
}

/** Envoie un rapport au commerçant : 200 si parti, 503 si aucun numéro configuré. */
async function deliver(res: Response, text: string, data: object): Promise<void> {
  const status = await sendToMerchant(text);
  if (status === 'aucun_numero') {
    res.status(503).json({ success: false, error: 'Aucun numéro commerçant configuré (MERCHANT_PHONE ou dashboard)' });
    return;
  }
  res.json({ success: true, data: { ...data, sent: status === 'envoye', status } });
}

// --- Rapports -----------------------------------------------------------------

n8nRouter.get(
  '/reports/daily',
  auth,
  handle('reports/daily', async (_req, res) => {
    res.json({ success: true, data: await buildDailyReport(new Date()) });
  }),
);

n8nRouter.post(
  '/reports/daily/send',
  auth,
  handle(
    'reports/daily/send',
    async (_req, res) => {
      const report = await buildDailyReport(new Date());
      await deliver(res, report.text, report);
    },
    502,
  ),
);

n8nRouter.get(
  '/reports/weekly',
  auth,
  handle('reports/weekly', async (_req, res) => {
    res.json({ success: true, data: await buildWeeklyReport() });
  }),
);

n8nRouter.post(
  '/reports/weekly/send',
  auth,
  handle(
    'reports/weekly/send',
    async (_req, res) => {
      const report = await buildWeeklyReport();
      await deliver(res, report.text, report);
    },
    502,
  ),
);

// --- Stock bas ----------------------------------------------------------------

n8nRouter.get(
  '/stock/low',
  auth,
  handle('stock/low', async (req, res) => {
    const query = thresholdQuery.safeParse(req.query);
    if (!query.success) return badRequest(res, query.error);
    res.json({ success: true, data: await buildLowStockReport(query.data.threshold) });
  }),
);

n8nRouter.post(
  '/stock/low/alert',
  auth,
  handle(
    'stock/low/alert',
    async (req, res) => {
      const query = thresholdQuery.safeParse(req.query);
      if (!query.success) return badRequest(res, query.error);
      const result = await sendLowStockAlert(query.data.threshold);
      if (result.reason === 'aucun_numero') {
        res
          .status(503)
          .json({ success: false, error: 'Aucun numéro commerçant configuré (MERCHANT_PHONE ou dashboard)' });
        return;
      }
      res.json({ success: true, data: result });
    },
    502,
  ),
);

// --- Relance des commandes abandonnées ------------------------------------------

n8nRouter.get(
  '/orders/abandoned',
  auth,
  handle('orders/abandoned', async (req, res) => {
    const query = abandonedQuery.safeParse(req.query);
    if (!query.success) return badRequest(res, query.error);
    res.json({ success: true, data: await listAbandonedOrders(query.data) });
  }),
);

n8nRouter.post(
  '/orders/:id/follow-up',
  auth,
  handle(
    'orders/follow-up',
    async (req, res) => {
      const id = idParam.safeParse(req.params.id);
      if (!id.success) return badRequest(res, id.error);
      const query = abandonedQuery.pick({ olderThanHours: true, maxAgeDays: true }).safeParse(req.query);
      if (!query.success) return badRequest(res, query.error);
      const result = await followUpOrder(id.data, query.data);
      if (!result) {
        res.status(404).json({ success: false, error: 'Commande introuvable' });
        return;
      }
      res.json({ success: true, data: result });
    },
    502,
  ),
);

// --- Broadcast (campagnes planifiées au dashboard) --------------------------------

n8nRouter.get(
  '/broadcast/audience',
  auth,
  handle('broadcast/audience', async (req, res) => {
    const query = audienceQuery.safeParse(req.query);
    if (!query.success) return badRequest(res, query.error);
    res.json({
      success: true,
      data: await getBroadcastAudience(query.data.segment, query.data.windowOnly === 'true'),
    });
  }),
);

n8nRouter.get(
  '/campaigns/due',
  auth,
  handle('campaigns/due', async (_req, res) => {
    res.json({ success: true, data: await listDueCampaigns(new Date()) });
  }),
);

n8nRouter.post(
  '/campaigns/:id/launch',
  auth,
  handle('campaigns/launch', async (req, res) => {
    const id = idParam.safeParse(req.params.id);
    if (!id.success) return badRequest(res, id.error);
    const result = await launchDueCampaign(id.data, new Date());
    if (!result.ok) {
      res.status(result.status).json({ success: false, error: result.error });
      return;
    }
    res.status(202).json({ success: true, data: { campaignId: result.campaignId, status: 'ACTIVE' } });
  }),
);
