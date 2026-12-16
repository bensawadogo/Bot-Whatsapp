/**
 * AfriBot — point d'entrée de l'application.
 *
 * Structure du démarrage :
 *  1. Chargement et validation des variables d'environnement (config/env.ts)
 *  2. Configuration du logger (config/logger.ts)
 *  3. Serveur Express avec middlewares de sécurité
 *  4. Routes webhook Evolution API
 *  5. Healthcheck + graceful shutdown (SIGTERM / SIGINT)
 *
 * Rappel : les messages entrants proviennent exclusivement de la Cloud API
 * Meta officielle, relayés par Evolution API (jamais Baileys).
 */
import 'dotenv/config';
import { config } from './config/env';
import { logger } from './config/logger';
import { prisma } from './config/database';
import { redisHealthCheck } from './config/redis';
import { startOrderExpiryJob } from './modules/orders/order.expiry';
import { startConversationRetentionJob } from './shared/conversation.retention';
import { startSmsFallbackJob } from './shared/sms/sms.fallback';
import { createSmsProvider } from './shared/sms/sms.provider';
import { app } from './app';

// L'application (middlewares, routes, erreurs) est construite dans app.ts.
// ---------------------------------------------------------------------------
// Démarrage du serveur — vérification Redis/Prisma avant d'accepter du trafic
// ---------------------------------------------------------------------------
async function checkDependencies(): Promise<{ redisOk: boolean; dbOk: boolean }> {
  const redisOk = await redisHealthCheck();
  let dbOk = true;
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch {
    dbOk = false;
  }
  return { redisOk, dbOk };
}

let stopExpiryJob: (() => void) | null = null;
let stopRetentionJob: (() => void) | null = null;
let stopSmsFallbackJob: (() => void) | null = null;

async function start(): Promise<void> {
  // En test on ne bloque jamais le démarrage (mocks ioredis / prisma)
  if (config.server.nodeEnv !== 'test') {
    const { redisOk, dbOk } = await checkDependencies();
    if (!redisOk || !dbOk) {
      logger.error(`Dépendances indisponibles au démarrage — redis=${redisOk} db=${dbOk}`);
      throw new Error('Startup healthcheck failed: Redis ou PostgreSQL injoignable');
    }
  }
  // Jobs de fond (hors tests) : libère le stock des commandes PENDING
  // abandonnées, efface le texte des vieilles conversations (RGPD).
  if (config.server.nodeEnv !== 'test') {
    stopExpiryJob = startOrderExpiryJob(undefined, config.retention.orderPendingExpiryMinutes);
    stopRetentionJob = startConversationRetentionJob(config.retention.conversationTextDays);
    // Relais SMS des messages transactionnels non lus (désactivé par défaut)
    if (config.sms.fallback.enabled) {
      stopSmsFallbackJob = startSmsFallbackJob(createSmsProvider(config.sms), config.sms.fallback);
    }
  }
  server.on('error', (err: Error) => {
    logger.error(`Échec démarrage HTTP : ${err.message}`);
    process.exit(1);
  });
}

const server = app.listen(config.server.port, () => {
  logger.info(`AfriBot démarré sur ${config.server.appUrl}:${config.server.port}`);
  void start().catch((err: Error) => {
    logger.error(`Arrêt — démarrage impossible : ${err.message}`);
    server.close(() => process.exit(1));
  });
});

// ---------------------------------------------------------------------------
// Graceful shutdown — arrêt propre sans perte de messages en cours
// ---------------------------------------------------------------------------
function shutdown(signal: string): void {
  logger.warn(`Signal ${signal} reçu — arrêt en cours...`);
  stopExpiryJob?.();
  stopRetentionJob?.();
  stopSmsFallbackJob?.();
  server.close(() => {
    logger.info('Serveur HTTP fermé. Processus terminé.');
    process.exit(0);
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('unhandledRejection', (reason: unknown) => {
  logger.error('Rejection non gérée', { reason: String(reason) });
});

process.on('uncaughtException', (err: Error) => {
  logger.error('Exception non interceptée', { message: err.message, stack: err.stack });
  process.exit(1);
});

// API d'écriture catalogue : /api/catalog (admin JWT) — catalog.admin.routes.ts
// Connexions Redis/Prisma vérifiées au démarrage (checkDependencies ci-dessus).
