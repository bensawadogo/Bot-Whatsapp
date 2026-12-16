/**
 * AfriBot — construction de l'application Express (sans démarrage du serveur).
 *
 * Séparée de index.ts pour pouvoir tester l'application RÉELLE (middlewares de
 * sécurité, limiteurs, ordre de montage des routeurs, gestion d'erreurs) sans
 * ouvrir de port. index.ts ne fait plus que : variables d'environnement,
 * écoute HTTP, jobs de fond, arrêt propre.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports
require('express-async-errors');
import path from 'path';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import rateLimit from 'express-rate-limit';

import { config } from './config/env';
import { logger } from './config/logger';
import { prisma } from './config/database';
import { redisHealthCheck } from './config/redis';
import { webhookRouter } from './shared/webhook.controller';
import { catalogRouter } from './routes/api/catalog.routes';
import { ordersRouter } from './routes/api/orders.routes';
import { authRouter } from './routes/api/auth.routes';
import { statsRouter } from './routes/api/stats.routes';
import { catalogAdminRouter } from './routes/api/catalog.admin.routes';
import { refundsRouter } from './routes/api/refunds.routes';
import { deliveryRouter } from './routes/api/delivery.routes';
import { configRouter } from './routes/api/config.routes';
import { onboardingRouter } from './routes/api/onboarding.routes';
import { templatesRouter } from './routes/api/templates.routes';
import { complianceRouter } from './routes/api/compliance.routes';
import { campaignsRouter } from './routes/api/campaigns.routes';
import { n8nRouter } from './routes/api/n8n.routes';

const app: Express = express();

// Derrière nginx : sans ceci, req.ip = IP du proxy et les rate limiters partagent un seul compteur.
app.set('trust proxy', 1);

// ---------------------------------------------------------------------------
// Middlewares globaux
// ---------------------------------------------------------------------------
app.use(helmet()); // En-têtes de sécurité HTTP
app.use(cors({ origin: [config.server.appUrl] })); // CORS (dashboard commerçant)
app.use(compression()); // Compression gzip — connexions lentes 2G/3G

// Rate limiting — anti-abuse (limite distincte par surface)
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 100,
  standardHeaders: true,
  legacyHeaders: false,
});

const webhookLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
});

// /webhook/messages est authentifié par HMAC (et Evolution API envoie tout depuis une seule IP) :
// on ne limite que le callback paiement, non signé côté fournisseur.
app.use('/webhook/payment', webhookLimiter);
app.use('/api', apiLimiter);

// Corps brut UNIQUEMENT pour /webhook/messages (HMAC sur le raw body + images)
app.use('/webhook/messages', express.raw({ type: 'application/json', limit: '10mb' }));
// CinetPay notifie en application/x-www-form-urlencoded sur /webhook/payment
app.use('/webhook/payment', express.urlencoded({ extended: false, limit: '100kb' }));
// JSON pour toutes les autres routes (/api + /webhook/payment)
app.use(express.json({ limit: '1mb' }));

// ---------------------------------------------------------------------------
// Healthcheck (utilisé par le HEALTHCHECK du Dockerfile)
// ---------------------------------------------------------------------------
app.get('/health', async (_req: Request, res: Response) => {
  try {
    const redisOk = await redisHealthCheck();
    let dbOk = true;
    try {
      await prisma.$queryRaw`SELECT 1`;
    } catch {
      dbOk = false;
    }
    if (redisOk && dbOk) {
      res.status(200).json({ status: 'ok', timestamp: new Date() });
    } else {
      res.status(503).json({ status: 'degraded', redis: redisOk, db: dbOk, timestamp: new Date() });
    }
  } catch {
    res.status(503).json({ status: 'degraded', redis: false, db: false, timestamp: new Date() });
  }
});

// ---------------------------------------------------------------------------
// Webhooks Evolution API (messages entrants Cloud API Meta)
// ---------------------------------------------------------------------------
app.use('/webhook', webhookRouter);

// ---------------------------------------------------------------------------
// API REST du dashboard (catalogue — Phase 1)
// ---------------------------------------------------------------------------
app.use('/api', catalogRouter);
app.use('/api', ordersRouter);
app.use('/api', catalogAdminRouter);
app.use('/api', refundsRouter);
app.use('/api/auth', authRouter);
app.use('/api/stats', statsRouter);
// MODULES 1, 3, 4 & 5 — livraison, configuration, onboarding, conformité
app.use('/api/delivery', deliveryRouter);
app.use('/api/config', configRouter);
app.use('/api/onboarding', onboardingRouter);
app.use('/api/templates', templatesRouter);
app.use('/api/compliance', complianceRouter);
// MODULE CAMPAGNES — pub ciblées CTWA + broadcast (anti-ban)
app.use('/api/campaigns', campaignsRouter);
// PHASE 4 — automatisations n8n (clé machine X-AfriBot-Api-Key, pas de JWT)
app.use('/api/n8n', n8nRouter);

// ---------------------------------------------------------------------------
// Dashboard commerçant — interface web statique (Phase 5)
// __dirname = src/ (dev) ou dist/ (prod) → ../public/dashboard dans les deux cas
// ---------------------------------------------------------------------------
app.use('/dashboard', express.static(path.join(__dirname, '../public/dashboard')));

// ---------------------------------------------------------------------------
// Gestion des erreurs
// ---------------------------------------------------------------------------
app.use((_req: Request, res: Response) => {
  res.status(404).json({ error: 'Route introuvable' });
});

app.use((err: Error, _req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) {
    next(err);
    return;
  }
  // Erreur du CLIENT (JSON mal formé, corps trop gros…) levée par les parseurs de
  // corps : 4xx explicite, sans trace d'erreur serveur ni détail technique.
  const clientStatus = (err as { status?: unknown }).status;
  if (typeof clientStatus === 'number' && clientStatus >= 400 && clientStatus < 500) {
    logger.warn(`Requête rejetée (${clientStatus}) : ${err.message}`);
    res.status(clientStatus).json({ error: clientStatus === 413 ? 'Corps de requête trop volumineux' : 'Requête invalide' });
    return;
  }
  logger.error(`Erreur non gérée : ${err.message}`, { stack: err.stack });
  res.status(500).json({ error: 'Erreur interne du serveur' });
});

export { app };
