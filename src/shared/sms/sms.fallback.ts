/**
 * AfriBot — relais SMS des messages WhatsApp transactionnels non lus.
 *
 * Cycle de vie d'une ligne `sms_fallbacks` (une par message WhatsApp) :
 *
 *   PENDING ──(accusé READ / PLAYED, ou le client écrit)──▶ READ / CANCELLED
 *      │
 *      └─(délai écoulé, réservation atomique)──▶ SENDING ──▶ SMS_SENT
 *                                                   │
 *                                                   ├─▶ PENDING (nouvel essai : le SMS n'est
 *                                                   │            certainement PAS parti)
 *                                                   └─▶ FAILED  (refus définitif, ou issue inconnue)
 *   PENDING trop ancien (SMS_FALLBACK_MAX_AGE_HOURS) ──▶ EXPIRED (information périmée)
 *
 * Garantie « au plus une fois » : un SMS n'est envoyé qu'après le passage
 * PENDING → SENDING par un `updateMany` conditionné au statut (même principe
 * que les compare-and-set des campagnes) ; deux instances du job ne peuvent
 * pas réserver la même ligne. Une ligne restée SENDING (crash pendant
 * l'appel au fournisseur) n'est JAMAIS renvoyée : elle passe FAILED.
 *
 * Périmètre : UNIQUEMENT les messages transactionnels marqués à l'envoi
 * (`messageSender.sendText(…, { smsFallback })`) — confirmation de commande,
 * reçu de paiement, suivi de livraison. Jamais le marketing ni les campagnes.
 *
 * Tout est désactivé par défaut (SMS_FALLBACK_ENABLED=false) : aucune
 * écriture en base, aucun job.
 */
import { config } from '../../config/env';
import { prisma } from '../../config/database';
import { logger } from '../../config/logger';
import { normalizePhone, redactPhone } from '../phone';
import { SmsProviderError, type SmsProvider } from './sms.provider';
import { toSmsText } from './sms.text';

/** Catégories de messages transactionnels relayables par SMS. */
export type SmsFallbackKind = 'ORDER_CONFIRMATION' | 'PAYMENT_CONFIRMATION' | 'DELIVERY_UPDATE';

export type SmsFallbackStatus = 'PENDING' | 'READ' | 'SENDING' | 'SMS_SENT' | 'FAILED' | 'CANCELLED' | 'EXPIRED';

/** Réglages du relais (sous-ensemble de `config.sms.fallback`). */
export interface SmsFallbackSettings {
  enabled: boolean;
  delayMinutes: number;
  intervalMinutes: number;
  batchSize: number;
  maxAgeHours: number;
}

/** Nombre maximal d'envois SMS tentés pour un même message. */
export const MAX_SMS_ATTEMPTS = 3;
/** Attente avant un nouvel essai (multipliée par le numéro de tentative). */
export const SMS_RETRY_BACKOFF_MS = 15 * 60 * 1000;
/** Une réservation SENDING plus vieille que ça est considérée interrompue. */
export const SMS_STALE_CLAIM_MS = 15 * 60 * 1000;
/** Les lignes terminées sont purgées après ce délai (données personnelles). */
export const SMS_FALLBACK_RETENTION_DAYS = 30;

const FINAL_STATUSES: SmsFallbackStatus[] = ['READ', 'SMS_SENT', 'FAILED', 'CANCELLED', 'EXPIRED'];
const MAX_ERROR_LENGTH = 500;

/**
 * Réglages actifs, ou `undefined` si le relais est désactivé. Lecture
 * défensive : une config partielle (tests) équivaut à « désactivé ».
 */
function activeSettings(): SmsFallbackSettings | undefined {
  const sms = (config as Partial<typeof config>).sms;
  return sms?.fallback.enabled === true ? sms.fallback : undefined;
}

function smsPrefix(): string | undefined {
  return (config as Partial<typeof config>).merchant?.name;
}

function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.slice(0, MAX_ERROR_LENGTH);
}

// ---------------------------------------------------------------------------
// Enregistrement / lecture / annulation
// ---------------------------------------------------------------------------

export interface RegisterSmsFallbackInput {
  phone: string;
  /** wamid renvoyé par l'API à l'envoi ; sans lui, aucun suivi possible. */
  wamid?: string | undefined;
  text: string;
  kind: SmsFallbackKind;
}

/**
 * Enregistre un message transactionnel parti sur WhatsApp. Ne lève JAMAIS
 * (l'envoi WhatsApp a déjà réussi, il ne doit pas paraître en échec).
 * Un nouveau suivi de livraison remplace les suivis encore en attente du
 * même client (seul le dernier état compte). Renvoie true si enregistré.
 */
export async function registerSmsFallback(input: RegisterSmsFallbackInput): Promise<boolean> {
  if (!activeSettings()) return false;
  const phone = normalizePhone(input.phone);
  const wamid = input.wamid?.trim();
  if (!phone || !wamid) {
    logger.debug(`Relais SMS non suivi (${input.kind}) : identifiant de message absent`);
    return false;
  }
  try {
    if (input.kind === 'DELIVERY_UPDATE') {
      await prisma.smsFallback.updateMany({
        where: { phone, kind: 'DELIVERY_UPDATE', status: 'PENDING' },
        data: { status: 'CANCELLED', lastError: 'remplacé par un suivi de livraison plus récent' },
      });
    }
    await prisma.smsFallback.upsert({
      where: { wamid },
      create: {
        phone,
        wamid,
        kind: input.kind,
        smsText: toSmsText(input.text, { prefix: smsPrefix() }),
        status: 'PENDING',
        sentAt: new Date(),
      },
      update: {},
    });
    return true;
  } catch (err) {
    logger.warn(`Relais SMS non enregistré (${input.kind}, ${redactPhone(phone)}) : ${String(err)}`);
    return false;
  }
}

/**
 * Accusé « lu » (READ, ou PLAYED pour un vocal) reçu pour `wamid` : plus de
 * SMS pour ce message. Idempotent ; renvoie true si une attente a été levée.
 */
export async function markSmsFallbackRead(wamid: string): Promise<boolean> {
  const id = wamid.trim();
  if (!activeSettings() || !id) return false;
  const hit = await prisma.smsFallback.updateMany({
    where: { wamid: id, status: 'PENDING' },
    data: { status: 'READ', readAt: new Date() },
  });
  return hit.count === 1;
}

/**
 * Annule les relais en attente d'un client (ex. : il vient d'écrire sur
 * WhatsApp, il a donc vu nos messages ; ou la livraison est terminée).
 * Seuls les messages envoyés AVANT `before` sont concernés. Renvoie le nombre annulé.
 */
export async function cancelSmsFallbacks(
  phone: string,
  reason: string,
  options: { kinds?: SmsFallbackKind[]; before?: Date } = {},
): Promise<number> {
  const normalized = normalizePhone(phone);
  if (!activeSettings() || !normalized) return 0;
  const hit = await prisma.smsFallback.updateMany({
    where: {
      phone: normalized,
      status: 'PENDING',
      sentAt: { lte: options.before ?? new Date() },
      ...(options.kinds !== undefined && { kind: { in: options.kinds } }),
    },
    data: { status: 'CANCELLED', lastError: reason.slice(0, MAX_ERROR_LENGTH) },
  });
  return hit.count;
}

// ---------------------------------------------------------------------------
// Job périodique
// ---------------------------------------------------------------------------

export interface SmsFallbackRunSummary {
  /** SMS acceptés par le fournisseur. */
  sent: number;
  /** Échecs sûrs (SMS non parti) reprogrammés. */
  retried: number;
  /** Échecs définitifs (ou issue inconnue). */
  failed: number;
  /** Lignes réservées entre-temps par un autre passage / une autre instance. */
  skipped: number;
  /** Messages trop anciens pour être encore relayés. */
  expired: number;
  /** Réservations SENDING interrompues, closes en FAILED (jamais renvoyées). */
  interrupted: number;
  /** Lignes terminées purgées. */
  purged: number;
}

interface DueRow {
  id: string;
  phone: string;
  smsText: string;
  attempts: number;
}

type Outcome = 'sent' | 'retried' | 'failed' | 'skipped';

/** Réserve puis envoie UN SMS ; ne lève jamais. */
async function relayOne(provider: SmsProvider, row: DueRow, now: Date): Promise<Outcome> {
  const claim = await prisma.smsFallback.updateMany({
    where: { id: row.id, status: 'PENDING' },
    data: { status: 'SENDING', claimedAt: now, attempts: { increment: 1 } },
  });
  if (claim.count !== 1) return 'skipped';

  const attempt = row.attempts + 1;
  let providerId: string;
  try {
    providerId = (await provider.send(row.phone, row.smsText)).id;
  } catch (err) {
    const retry = err instanceof SmsProviderError && err.retryable && attempt < MAX_SMS_ATTEMPTS;
    logger.warn(
      `Relais SMS ${retry ? 'reporté' : 'abandonné'} (${redactPhone(row.phone)}, tentative ${attempt}/${MAX_SMS_ATTEMPTS}) : ${errorText(err)}`,
    );
    await prisma.smsFallback.update({
      where: { id: row.id },
      data: retry
        ? {
            status: 'PENDING',
            nextAttemptAt: new Date(now.getTime() + SMS_RETRY_BACKOFF_MS * attempt),
            lastError: errorText(err),
          }
        : { status: 'FAILED', lastError: errorText(err) },
    });
    return retry ? 'retried' : 'failed';
  }

  // Le SMS est parti : une erreur d'écriture ici laisse la ligne SENDING,
  // close plus tard en FAILED — jamais renvoyée (au plus une fois).
  await prisma.smsFallback.update({
    where: { id: row.id },
    data: { status: 'SMS_SENT', smsSentAt: new Date(), smsProviderId: providerId, lastError: null },
  });
  logger.info(`SMS de relais envoyé à ${redactPhone(row.phone)} via ${provider.name}`);
  return 'sent';
}

/**
 * Un passage du job : clôt les réservations interrompues, expire les
 * messages trop anciens, relaie par SMS (au plus `batchSize`) les messages
 * non lus depuis `delayMinutes`, puis purge les lignes terminées anciennes.
 */
export async function processDueSmsFallbacks(
  provider: SmsProvider,
  settings: Pick<SmsFallbackSettings, 'delayMinutes' | 'batchSize' | 'maxAgeHours'>,
  now: Date = new Date(),
): Promise<SmsFallbackRunSummary> {
  const summary: SmsFallbackRunSummary = {
    sent: 0,
    retried: 0,
    failed: 0,
    skipped: 0,
    expired: 0,
    interrupted: 0,
    purged: 0,
  };
  const at = (ms: number): Date => new Date(now.getTime() - ms);

  summary.interrupted = (
    await prisma.smsFallback.updateMany({
      where: { status: 'SENDING', claimedAt: { lt: at(SMS_STALE_CLAIM_MS) } },
      data: { status: 'FAILED', lastError: 'envoi interrompu — issue inconnue, aucun nouvel essai' },
    })
  ).count;

  summary.expired = (
    await prisma.smsFallback.updateMany({
      where: { status: 'PENDING', sentAt: { lt: at(settings.maxAgeHours * 3_600_000) } },
      data: { status: 'EXPIRED' },
    })
  ).count;

  const due: DueRow[] = await prisma.smsFallback.findMany({
    where: {
      status: 'PENDING',
      sentAt: { lte: at(settings.delayMinutes * 60_000) },
      OR: [{ nextAttemptAt: null }, { nextAttemptAt: { lte: now } }],
    },
    select: { id: true, phone: true, smsText: true, attempts: true },
    orderBy: { sentAt: 'asc' },
    take: settings.batchSize,
  });

  for (const row of due) {
    try {
      summary[await relayOne(provider, row, now)] += 1;
    } catch (err) {
      // Erreur base pendant la réservation / l'écriture : la ligne reste
      // PENDING (non réservée) ou SENDING (close plus tard en FAILED).
      logger.error(`Relais SMS ${row.id} : ${String(err)}`);
    }
  }

  summary.purged = (
    await prisma.smsFallback.deleteMany({
      where: { status: { in: FINAL_STATUSES }, updatedAt: { lt: at(SMS_FALLBACK_RETENTION_DAYS * 86_400_000) } },
    })
  ).count;

  if (summary.sent + summary.retried + summary.failed + summary.expired + summary.interrupted > 0) {
    logger.info(
      `Relais SMS : ${summary.sent} envoyé(s), ${summary.retried} reporté(s), ${summary.failed} en échec, ` +
        `${summary.expired} expiré(s), ${summary.interrupted} interrompu(s)`,
    );
  }
  return summary;
}

/**
 * Lance le job périodique (timer `unref()`, jamais deux passages en même
 * temps). Retourne la fonction d'arrêt.
 */
export function startSmsFallbackJob(provider: SmsProvider, settings: SmsFallbackSettings): () => void {
  let running = false;
  const tick = (): void => {
    if (running) return;
    running = true;
    void processDueSmsFallbacks(provider, settings)
      .catch((err: unknown) => {
        logger.error(`Job de relais SMS en échec : ${String(err)}`);
      })
      .finally(() => {
        running = false;
      });
  };
  const timer = setInterval(tick, settings.intervalMinutes * 60_000);
  timer.unref();
  logger.info(
    `Relais SMS actif : fournisseur ${provider.name}, délai ${settings.delayMinutes} min, ` +
      `passage toutes les ${settings.intervalMinutes} min`,
  );
  return () => clearInterval(timer);
}
