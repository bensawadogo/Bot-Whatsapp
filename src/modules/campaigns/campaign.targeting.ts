/**
 * AfriBot — ciblage des campagnes (RÈGLE META 1 : opt-in strict).
 *
 * Toute la sélection est faite EN SQL (agrégat par numéro + LIMIT/curseur) :
 * aucune liste de contacts n'est chargée entièrement en mémoire.
 *
 * Un contact est éligible si :
 *  - il nous a écrit au moins une fois (conversation_logs.fromMe = false) ;
 *  - il ne s'est PAS désinscrit (contact_preferences.marketingOptOutAt NULL) ;
 *  - son DERNIER message entrant correspond au segment ;
 *  - (campagne sans template approuvé) son dernier message date de < 24 h.
 */
import { Prisma } from '@prisma/client';

import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { SERVICE_WINDOW_MS } from '../../shared/meta.compliance';
import type { TargetSegment } from './campaign.types';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Taille de page par défaut (curseur) pour parcourir les contacts éligibles. */
export const ELIGIBLE_PAGE_SIZE = 500;

/** Options de ciblage. */
export interface EligibleContactsOptions {
  /** true = seuls les contacts dans la fenêtre de service 24 h (pas de template). */
  inWindowOnly?: boolean | undefined;
  /** Nombre maximal de numéros renvoyés (défaut 500). */
  take?: number | undefined;
  /** Curseur : renvoie les numéros strictement supérieurs (tri croissant). */
  afterPhone?: string | undefined;
  /** Date de référence (tests). */
  now?: Date | undefined;
}

/**
 * Le segment DORMANT (> 90 jours sans contact) est par définition HORS
 * fenêtre 24 h : il exige un template Meta approuvé.
 */
export function segmentRequiresTemplate(segment: TargetSegment | string): boolean {
  return segment === 'DORMANT';
}

/** Clause HAVING sur le dernier message entrant, selon segment + fenêtre. */
function havingClause(segment: string, inWindowOnly: boolean, now: Date): Prisma.Sql {
  const conditions: Prisma.Sql[] = [];
  const lastInbound = Prisma.sql`MAX(cl."createdAt")`;
  switch (segment) {
    case 'ACTIVE_30':
      conditions.push(Prisma.sql`${lastInbound} >= ${new Date(now.getTime() - 30 * DAY_MS)}`);
      break;
    case 'ACTIVE_90':
      conditions.push(Prisma.sql`${lastInbound} >= ${new Date(now.getTime() - 90 * DAY_MS)}`);
      break;
    case 'DORMANT':
      // Dernier contact il y a PLUS de 90 jours (et non « un vieux message »)
      conditions.push(Prisma.sql`${lastInbound} < ${new Date(now.getTime() - 90 * DAY_MS)}`);
      break;
    default:
      break;
  }
  if (inWindowOnly) {
    conditions.push(Prisma.sql`${lastInbound} >= ${new Date(now.getTime() - SERVICE_WINDOW_MS)}`);
  }
  return conditions.length > 0 ? Prisma.sql`HAVING ${Prisma.join(conditions, ' AND ')}` : Prisma.empty;
}

/** Sous-requête des numéros éligibles (sans tri ni limite). */
function eligibleQuery(segment: string, inWindowOnly: boolean, now: Date, afterPhone?: string): Prisma.Sql {
  const neverOrdered =
    segment === 'NEW'
      ? Prisma.sql`AND NOT EXISTS (SELECT 1 FROM "orders" o WHERE o."phoneNumber" = cl."phone")`
      : Prisma.empty;
  const cursor = afterPhone ? Prisma.sql`AND cl."phone" > ${afterPhone}` : Prisma.empty;
  return Prisma.sql`
    SELECT cl."phone" AS "phone"
    FROM "conversation_logs" cl
    LEFT JOIN "contact_preferences" cp ON cp."phone" = cl."phone"
    WHERE cl."fromMe" = false
      AND cp."marketingOptOutAt" IS NULL
      AND length(cl."phone") >= 8
      ${neverOrdered}
      ${cursor}
    GROUP BY cl."phone"
    ${havingClause(segment, inWindowOnly, now)}
  `;
}

/**
 * Numéros ÉLIGIBLES à une campagne (page triée par numéro, curseur
 * `afterPhone`). Segments :
 *  - ACTIVE_30 / ACTIVE_90 : dernier message dans les 30 / 90 derniers jours ;
 *  - DORMANT : dernier message il y a plus de 90 jours (template requis) ;
 *  - NEW     : opt-in n'ayant JAMAIS commandé ;
 *  - ALL     : tous les contacts opt-in non désinscrits.
 */
export async function getEligibleContacts(
  merchantId: string,
  segment: TargetSegment | string,
  options: EligibleContactsOptions = {},
): Promise<string[]> {
  void merchantId; // mono-commerçant (Phase 5b : filtrer par tenant)
  const now = options.now ?? new Date();
  const take = Math.min(5_000, Math.max(1, Math.floor(options.take ?? ELIGIBLE_PAGE_SIZE)));
  const rows = await prisma.$queryRaw<{ phone: string }[]>(Prisma.sql`
    ${eligibleQuery(segment, options.inWindowOnly === true, now, options.afterPhone)}
    ORDER BY "phone" ASC
    LIMIT ${take}
  `);
  const phones = rows.map((row) => row.phone);
  logger.debug(`getEligibleContacts(${segment}) → ${phones.length} contacts (page ≤ ${take})`);
  return phones;
}

/** Nombre de contacts éligibles (COUNT SQL — aucun chargement en mémoire). */
export async function countEligibleContacts(
  merchantId: string,
  segment: TargetSegment | string,
  options: Pick<EligibleContactsOptions, 'inWindowOnly' | 'now'> = {},
): Promise<number> {
  void merchantId;
  const now = options.now ?? new Date();
  const rows = await prisma.$queryRaw<{ count: bigint }[]>(Prisma.sql`
    SELECT COUNT(*)::bigint AS "count"
    FROM (${eligibleQuery(segment, options.inWindowOnly === true, now)}) AS eligible
  `);
  return Number(rows[0]?.count ?? 0);
}
