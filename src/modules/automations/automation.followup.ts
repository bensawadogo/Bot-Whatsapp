/**
 * AfriBot — automatisations n8n : relance des commandes abandonnées.
 *
 * Une commande est « abandonnée » si elle a été passée en Mobile Money et
 * jamais payée : encore PENDING, ou annulée AUTOMATIQUEMENT par le job
 * d'expiration (`expiredAt` renseigné). Une commande annulée par le client ou
 * le commerçant n'est JAMAIS relancée.
 *
 * Elle est relançable si :
 *  - elle a au moins `olderThanHours` heures (24 h minimum) et au plus
 *    `maxAgeDays` jours ;
 *  - elle n'a jamais été relancée (`followUpSentAt` NULL) — au plus UNE relance ;
 *  - le client n'a passé AUCUNE commande depuis (il est revenu, ou une
 *    commande plus récente sera relancée à la place) ;
 *  - le client ne s'est pas désinscrit du marketing (STOP) — une relance
 *    panier est un message MARKETING au sens de Meta.
 *
 * L'envoi passe EXCLUSIVEMENT par `messageSender` (garde-fous Meta) :
 *  - fenêtre 24 h ouverte → message de service (contrôle de contenu, opt-in) ;
 *  - fenêtre fermée → template MARKETING approuvé (N8N_FOLLOWUP_TEMPLATE_NAME),
 *    opt-in + opt-out vérifiés par `sendTemplate` ; sans template configuré,
 *    la commande est ignorée (jamais de texte libre hors fenêtre).
 * La relance est réservée de façon ATOMIQUE avant l'envoi (au plus une fois,
 * même si n8n rejoue l'appel ou si deux exécutions se chevauchent).
 */
import type { Prisma } from '@prisma/client';

import { prisma } from '../../config/database';
import { config } from '../../config/env';
import { logger } from '../../config/logger';
import { formatPrice, shortRef } from '../../shared/format';
import { checkWindowCompliance } from '../../shared/meta.compliance';
import { normalizePhone, redactPhone } from '../../shared/phone';
import { messageSender, type TemplateMessage } from '../../shared/sender';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** Délai minimal avant relance (exigence Phase 4 : 24 h). */
export const MIN_FOLLOWUP_HOURS = 24;
/** Âge maximal d'une commande relançable par défaut (jours). */
export const DEFAULT_FOLLOWUP_MAX_AGE_DAYS = 7;
/** Candidats lus par passage (borne la charge DB). */
const CANDIDATE_SCAN_LIMIT = 200;

/** Options de sélection des commandes abandonnées. */
export interface AbandonedOrdersOptions {
  olderThanHours?: number | undefined;
  maxAgeDays?: number | undefined;
  limit?: number | undefined;
  now?: Date | undefined;
}

/** Commande abandonnée relançable (numéro MASQUÉ : n8n n'en a pas besoin). */
export interface AbandonedOrder {
  orderId: string;
  ref: string;
  total: number;
  totalFormatted: string;
  status: 'PENDING' | 'CANCELLED';
  createdAt: string;
  itemsCount: number;
  customer: string;
}

/** Raison pour laquelle une commande n'est pas relancée. */
export type FollowUpSkipReason =
  | 'non_abandonnee'
  | 'trop_recente'
  | 'trop_ancienne'
  | 'deja_relancee'
  | 'client_revenu'
  | 'desinscrit'
  | 'hors_fenetre_sans_template';

/** Résultat d'une relance (POST /api/n8n/orders/:id/follow-up). */
export type FollowUpResult =
  | { orderId: string; sent: true; status: 'envoyee'; channel: 'service' | 'template' }
  | { orderId: string; sent: false; status: 'ignoree'; reason: FollowUpSkipReason }
  | { orderId: string; sent: false; status: 'bloquee'; channel: 'service' | 'template' };

const candidateSelect = {
  id: true,
  phoneNumber: true,
  total: true,
  status: true,
  paymentMethod: true,
  createdAt: true,
  expiredAt: true,
  followUpSentAt: true,
  _count: { select: { items: true } },
} satisfies Prisma.OrderSelect;

type CandidateRow = Prisma.OrderGetPayload<{ select: typeof candidateSelect }>;

/** Bornes de fraîcheur (validées par la route ; re-bornées ici par sécurité). */
function bounds(options: AbandonedOrdersOptions): { now: Date; cutoff: Date; floor: Date } {
  const now = options.now ?? new Date();
  const hours = Math.max(MIN_FOLLOWUP_HOURS, Math.floor(options.olderThanHours ?? MIN_FOLLOWUP_HOURS));
  const days = Math.max(1, Math.floor(options.maxAgeDays ?? DEFAULT_FOLLOWUP_MAX_AGE_DAYS));
  return {
    now,
    cutoff: new Date(now.getTime() - hours * HOUR_MS),
    floor: new Date(now.getTime() - days * DAY_MS),
  };
}

/** Abandonnée = Mobile Money jamais payée (PENDING, ou CANCELLED par expiration). */
function isAbandoned(row: Pick<CandidateRow, 'paymentMethod' | 'status' | 'expiredAt'>): boolean {
  if (row.paymentMethod !== 'MOBILE_MONEY') return false;
  return row.status === 'PENDING' || (row.status === 'CANCELLED' && row.expiredAt !== null);
}

/** Filtre Prisma équivalent à `isAbandoned` + fenêtre d'âge + jamais relancée. */
function candidateWhere(cutoff: Date, floor: Date): Prisma.OrderWhereInput {
  return {
    paymentMethod: 'MOBILE_MONEY',
    followUpSentAt: null,
    createdAt: { lte: cutoff, gte: floor },
    OR: [{ status: 'PENDING' }, { status: 'CANCELLED', expiredAt: { not: null } }],
  };
}

/**
 * Applique les règles qui dépendent d'AUTRES lignes (commande plus récente du
 * même client, désinscription STOP). Deux requêtes pour tout le lot.
 */
async function rejectionsFor(rows: CandidateRow[]): Promise<Map<string, FollowUpSkipReason>> {
  const reasons = new Map<string, FollowUpSkipReason>();
  if (rows.length === 0) return reasons;

  const rawPhones = [...new Set(rows.map((r) => r.phoneNumber))];
  const normalized = [...new Set(rawPhones.map(normalizePhone).filter((p) => p.length > 0))];
  const oldest = rows.reduce((min, r) => (r.createdAt < min ? r.createdAt : min), rows[0].createdAt);

  const [later, optedOut] = await Promise.all([
    prisma.order.findMany({
      where: { phoneNumber: { in: rawPhones }, createdAt: { gt: oldest } },
      select: { id: true, phoneNumber: true, createdAt: true },
    }),
    prisma.contactPreference.findMany({
      where: { phone: { in: normalized }, marketingOptOutAt: { not: null } },
      select: { phone: true },
    }),
  ]);
  const optedOutSet = new Set(optedOut.map((p) => p.phone));

  for (const row of rows) {
    const phone = normalizePhone(row.phoneNumber);
    if (optedOutSet.has(phone)) {
      reasons.set(row.id, 'desinscrit');
      continue;
    }
    const cameBack = later.some(
      (o) => o.id !== row.id && normalizePhone(o.phoneNumber) === phone && o.createdAt > row.createdAt,
    );
    if (cameBack) reasons.set(row.id, 'client_revenu');
  }
  return reasons;
}

function toAbandoned(row: CandidateRow): AbandonedOrder {
  return {
    orderId: row.id,
    ref: shortRef(row.id),
    total: row.total,
    totalFormatted: formatPrice(row.total),
    status: row.status as AbandonedOrder['status'],
    createdAt: row.createdAt.toISOString(),
    itemsCount: row._count.items,
    customer: redactPhone(row.phoneNumber),
  };
}

/** Commandes abandonnées relançables, les plus anciennes d'abord. */
export async function listAbandonedOrders(options: AbandonedOrdersOptions = {}): Promise<AbandonedOrder[]> {
  const { cutoff, floor } = bounds(options);
  const limit = Math.min(100, Math.max(1, Math.floor(options.limit ?? 50)));
  const rows = await prisma.order.findMany({
    where: candidateWhere(cutoff, floor),
    orderBy: { createdAt: 'asc' },
    take: CANDIDATE_SCAN_LIMIT,
    select: candidateSelect,
  });
  const rejected = await rejectionsFor(rows);
  return rows.filter((row) => !rejected.has(row.id)).slice(0, limit).map(toAbandoned);
}

/** Texte de service (fenêtre 24 h ouverte) — sans terme promotionnel. */
export function followUpServiceText(ref: string, total: number): string {
  return (
    `Bonjour 👋 Votre commande #${ref} (${formatPrice(total)}) n'a pas été finalisée.\n` +
    'Répondez « catalogue » pour la reprendre, ou « aide » pour parler au commerçant.\n' +
    'Répondez STOP pour ne plus recevoir ce type de message.'
  );
}

/** Template MARKETING approuvé (hors fenêtre) : {{1}} = référence, {{2}} = montant FCFA. */
function followUpTemplate(name: string, ref: string, total: number): TemplateMessage {
  return {
    name,
    language: config.n8n.followUpTemplateLanguage,
    category: 'MARKETING',
    components: [
      {
        type: 'body',
        parameters: [
          { type: 'text', text: `#${ref}` },
          { type: 'text', text: String(Math.round(total)) },
        ],
      },
    ],
  };
}

/** Raison d'inéligibilité propre à la ligne (âge, statut, relance déjà faite). */
function ownSkipReason(row: CandidateRow, cutoff: Date, floor: Date): FollowUpSkipReason | null {
  if (!isAbandoned(row)) return 'non_abandonnee';
  if (row.followUpSentAt !== null) return 'deja_relancee';
  if (row.createdAt > cutoff) return 'trop_recente';
  if (row.createdAt < floor) return 'trop_ancienne';
  return null;
}

/**
 * Relance UNE commande abandonnée. Renvoie null si la commande n'existe pas.
 * Les erreurs réseau de l'envoi remontent à l'appelant (→ 502) ; la relance
 * reste alors marquée (au plus une tentative : jamais de doublon chez le client).
 */
export async function followUpOrder(
  orderId: string,
  options: Pick<AbandonedOrdersOptions, 'maxAgeDays' | 'olderThanHours' | 'now'> = {},
): Promise<FollowUpResult | null> {
  const { now, cutoff, floor } = bounds(options);
  const row = await prisma.order.findUnique({ where: { id: orderId }, select: candidateSelect });
  if (!row) return null;

  const skip = ownSkipReason(row, cutoff, floor) ?? (await rejectionsFor([row])).get(row.id) ?? null;
  if (skip) return { orderId, sent: false, status: 'ignoree', reason: skip };

  const phone = normalizePhone(row.phoneNumber);
  const ref = shortRef(row.id);
  const window = await checkWindowCompliance(phone, now);
  const channel: 'service' | 'template' = window.status === 'IN_WINDOW' ? 'service' : 'template';
  const templateName = config.n8n.followUpTemplateName;
  if (channel === 'template' && !templateName) {
    return { orderId, sent: false, status: 'ignoree', reason: 'hors_fenetre_sans_template' };
  }

  // Réservation ATOMIQUE : un seul appel peut passer de NULL à « relancée ».
  const claimed = await prisma.order.updateMany({
    where: { id: orderId, followUpSentAt: null },
    data: { followUpSentAt: now },
  });
  if (claimed.count !== 1) return { orderId, sent: false, status: 'ignoree', reason: 'deja_relancee' };

  const delivered =
    channel === 'service'
      ? await messageSender.trySendText(phone, followUpServiceText(ref, row.total))
      : await messageSender.sendTemplate(phone, followUpTemplate(templateName ?? '', ref, row.total));

  if (!delivered) {
    logger.warn(`Relance de la commande ${ref} bloquée par un garde-fou Meta (${redactPhone(phone)})`);
    return { orderId, sent: false, status: 'bloquee', channel };
  }
  logger.info(`Relance de la commande abandonnée ${ref} envoyée (${channel}, ${redactPhone(phone)})`);
  return { orderId, sent: true, status: 'envoyee', channel };
}
