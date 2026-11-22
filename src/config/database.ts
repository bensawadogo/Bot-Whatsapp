/**
 * AfriBot — client Prisma (PostgreSQL).
 *
 * Singleton partagé par tous les modules (catalogue, commandes, paiements).
 * Le logging des requêtes est activé uniquement hors production afin de
 * ne pas dégrader les performances ni polluer les logs en production.
 */
import { PrismaClient, type Prisma } from '@prisma/client';

import { config } from './env';
import { logger } from './logger';

/** Niveaux émis sous forme d'événements (routés vers winston ci-dessous). */
type PrismaLogEvent = 'query' | 'warn' | 'error';

const logDefinitions: Prisma.LogDefinition[] = config.server.isProduction
  ? [
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ]
  : [
      { emit: 'event', level: 'query' },
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ];

export const prisma = new PrismaClient<Prisma.PrismaClientOptions, PrismaLogEvent>({
  log: logDefinitions,
});

// Les requêtes Prisma sont routées vers winston (un seul système de logs).
// En production, l'événement 'query' n'est jamais émis (non déclaré ci-dessus).
prisma.$on('query', (event: Prisma.QueryEvent) => {
  logger.debug(`Prisma query (${event.duration}ms) : ${event.query}`);
});

prisma.$on('warn', (event: Prisma.LogEvent) => {
  logger.warn(`Prisma : ${event.message}`);
});

prisma.$on('error', (event: Prisma.LogEvent) => {
  logger.error(`Prisma : ${event.message}`);
});
