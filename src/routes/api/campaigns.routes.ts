/**
 * AfriBot — routes API campagnes (MODULE CAMPAGNES).
 * Toutes protégées par authMiddleware (dashboard commerçant).
 *
 * RÈGLE META 1 : N'envoyer QU'à des contacts qui ont écrit en premier (et sans STOP).
 * RÈGLE META 2 : Hors fenêtre 24 h, uniquement un template Meta approuvé.
 * RÈGLE META 3 : Respecter le rate limiting du tier actuel (lots horaires).
 * RÈGLE META 4 : Surveiller le blockRate — si > 2 % → pause automatique.
 * RÈGLE META 5 : Ne JAMAIS acheter ou scraper des listes.
 */
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';

import { logger } from '../../config/logger';
import { authMiddleware } from '../../shared/auth.middleware';
import * as campaignService from '../../modules/campaigns/campaign.service';

export const campaignsRouter: Router = Router();

campaignsRouter.use(authMiddleware);

// --- Schémas Zod -----------------------------------------------------------

const SEGMENTS = ['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW'] as const;
const TYPES = ['CTWA', 'BROADCAST', 'REACTIVATION'] as const;

const createSchema = z.object({
  name: z.string().min(1).max(120),
  type: z.enum(TYPES),
  templateKey: z.string().min(1),
  templateParams: z.string().max(2000).optional(),
  /** Nom exact d'un template Meta APPROUVÉ (snake_case, WhatsApp Manager). */
  metaTemplateName: z
    .string()
    .regex(/^[a-z0-9_]{1,512}$/, 'Nom de template Meta invalide (minuscules, chiffres, _)')
    .optional(),
  metaTemplateLanguage: z
    .string()
    .regex(/^[a-z]{2,3}(_[A-Z]{2})?$/, 'Code langue invalide (ex: fr, en_US)')
    .optional(),
  targetSegment: z.enum(SEGMENTS),
  scheduledAt: z.coerce.date().optional(),
});

// --- GET /api/campaigns — historique + métriques ----------------------------

campaignsRouter.get('/', async (_req: Request, res: Response) => {
  const campaigns = await campaignService.listCampaigns(campaignService.defaultMerchantId());
  res.json({ campaigns });
});

// --- GET /api/campaigns/quality — score qualité (AVANT /:id pour éviter le shadowing) ---

campaignsRouter.get('/quality', async (_req: Request, res: Response) => {
  const quality = await campaignService.getQualitySnapshot(campaignService.defaultMerchantId());
  res.json(quality);
});

// --- POST /api/campaigns — création -----------------------------------------

campaignsRouter.post('/', async (req: Request, res: Response) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: 'Requête invalide', details: parsed.error.flatten() });
    return;
  }

  // Validation métier (template connu, segment compatible avec la fenêtre 24 h)
  const result = await campaignService.createCampaign(campaignService.defaultMerchantId(), parsed.data);
  if (!result.ok) {
    res.status(400).json({ error: result.error });
    return;
  }
  logger.info(`Campagne « ${result.campaign.name} » créée depuis le dashboard`);
  res.status(201).json({ success: true, campaign: result.campaign });
});

// --- POST /api/campaigns/:id/send — lancement (DRAFT) ou reprise (PAUSED) ---

campaignsRouter.post('/:id/send', async (req: Request, res: Response) => {
  const campaignId = req.params.id;
  // Prise en charge ATOMIQUE avant de répondre : un double clic ne peut pas
  // lancer deux envois (le second reçoit 409).
  const claim = await campaignService.claimCampaignForSending(campaignId);
  if (!claim.ok) {
    res.status(claim.status).json({ error: claim.error });
    return;
  }

  // Lot d'envoi asynchrone (2 s entre messages : la réponse HTTP n'attend pas)
  setImmediate(() => {
    campaignService.runCampaignBatch(claim.campaign).catch((err: unknown) => {
      logger.error(`Envoi campagne ${campaignId} échoué : ${String(err)}`);
    });
  });
  res.status(202).json({ success: true, message: 'Envoi en cours', campaignId });
});

// --- POST /api/campaigns/:id/pause — pause manuelle -------------------------

campaignsRouter.post('/:id/pause', async (req: Request, res: Response) => {
  const paused = await campaignService.pauseCampaign(req.params.id, 'pause manuelle (dashboard)');
  if (!paused) {
    res.status(404).json({ error: 'Campagne introuvable' });
    return;
  }
  res.json({ success: true, campaign: paused });
});

// --- GET /api/campaigns/:id/stats — métriques détaillées --------------------

campaignsRouter.get('/:id/stats', async (req: Request, res: Response) => {
  const stats = await campaignService.getCampaignStats(req.params.id);
  if (!stats) {
    res.status(404).json({ error: 'Campagne introuvable' });
    return;
  }
  res.json(stats);
});
