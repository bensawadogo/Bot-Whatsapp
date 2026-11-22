/**
 * AfriBot — conformité Meta : fenêtre de service 24 h, opt-in et journal.
 *
 * Source de vérité : table `conversation_logs` (PostgreSQL, durable) ; un cache
 * Redis dérivé (compliance:window:{phone}, TTL 24 h) évite une requête par envoi.
 * Façade publique : meta.compliance.ts.
 */
import { logger } from '../config/logger';
import { config } from '../config/env';
import { prisma } from '../config/database';
import { redis } from '../config/redis';
import { normalizePhone, redactPhone } from './phone';

/** Durée de la fenêtre de service Meta : 24 h en millisecondes. */
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Statut de la fenêtre de service 24 h de Meta. */
export type WindowStatusValue = 'IN_WINDOW' | 'OUT_WINDOW';

/** Résultat de `checkWindowCompliance()`. */
export interface WindowStatus {
  status: WindowStatusValue;
  /** Millisecondes restantes avant fermeture (0 si déjà fermée). */
  remainingMs: number;
  /** Dernier message entrant connu du client (null si jamais écrit). */
  lastInboundAt: Date | null;
}

/**
 * Numéro WhatsApp normalisé (sans « + », ni suffixe @s.whatsapp.net).
 * Alias historique de `normalizePhone` (src/shared/phone.ts — source unique).
 */
export const normalize = normalizePhone;

/**
 * Clé Redis du cache de la fenêtre 24 h (timestamp du dernier message CLIENT).
 * Cache dérivé de `conversation_logs` : lis d'abord Redis, ne requête la
 * base que sur un miss.
 */
function redisWindowKey(phone: string): string {
  return `${config.redis.prefix}compliance:window:${phone}`;
}

/** TTL du cache fenêtre (24 h) — aligné sur la fenêtre Meta. */
const WINDOW_CACHE_TTL_SECONDS = Math.floor(SERVICE_WINDOW_MS / 1000);

/**
 * Lit le timestamp (ms) du dernier entrant depuis le cache. null = miss
 * (à re-vérifier en base). Lève une erreur si Redis est indisponible.
 */
async function readCachedInbound(phone: string): Promise<number | null> {
  const raw = await redis.get(redisWindowKey(phone));
  if (raw === null) return null;
  const timestamp = Number(raw);
  if (!Number.isFinite(timestamp) || timestamp <= 0) return null;
  return timestamp;
}

/** Écrit le timestamp en cache (best-effort : ne doit jamais casser l'envoi). */
async function writeCachedInbound(phone: string, timestampMs: number): Promise<void> {
  try {
    await redis.set(redisWindowKey(phone), String(timestampMs), 'EX', WINDOW_CACHE_TTL_SECONDS);
  } catch (err) {
    logger.warn(`Cache fenêtre non écrit (${redactPhone(phone)}) : ${String(err)}`);
  }
}

/** Construit le WindowStatus depuis le dernier entrant (ms). */
function windowStatusFromInbound(timestampMs: number, now: Date): WindowStatus {
  const elapsed = now.getTime() - timestampMs;
  const remainingMs = SERVICE_WINDOW_MS - elapsed;
  return {
    status: remainingMs > 0 ? 'IN_WINDOW' : 'OUT_WINDOW',
    remainingMs: Math.max(0, remainingMs),
    lastInboundAt: new Date(timestampMs),
  };
}

// ---------------------------------------------------------------------------
// 2. enforceOptIn — le client nous a-t-il écrit en premier ?
// ---------------------------------------------------------------------------

/**
 * Vérifie dans `conversation_logs` que le client a déjà initié la
 * conversation. Sans opt-in, l'envoi doit être bloqué (sauf template
 * pré-approuvé).
 *
 * @returns true si le client nous a déjà écrit au moins une fois.
 */
export async function enforceOptIn(customerPhone: string): Promise<boolean> {
  const phone = normalize(customerPhone);
  try {
    const cached = await readCachedInbound(phone);
    if (cached !== null) return true;

    const firstInbound = await prisma.conversationLog.findFirst({
      where: { phone, fromMe: false },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });
    if (!firstInbound) {
      logger.warn(`Conformité Meta : envoi bloqué — aucun opt-in de ${redactPhone(phone)}`);
      return false;
    }
    // Opt-in prouvé : on alimente le cache si le message est dans la fenêtre
    if (Date.now() - firstInbound.createdAt.getTime() < SERVICE_WINDOW_MS) {
      void writeCachedInbound(phone, firstInbound.createdAt.getTime());
    }
    return true;
  } catch (err) {
    // Base/Redis indisponible : on refuse par défaut (fail-safe anti-ban)
    logger.error(`enforceOptIn(${redactPhone(phone)}) : ${String(err)}`);
    return false;
  }
}

// ---------------------------------------------------------------------------
// 3. checkWindowCompliance — fenêtre de service 24 h
// ---------------------------------------------------------------------------

/**
 * Calcule le statut de la fenêtre de 24 h depuis le DERNIER message CLIENT
 * (nos propres réponses ne rouvrent pas la fenêtre — règle Meta).
 *
 * @param now Injectable pour les tests.
 */
export async function checkWindowCompliance(
  customerPhone: string,
  now: Date = new Date(),
): Promise<WindowStatus> {
  const phone = normalize(customerPhone);
  try {
    const cached = await readCachedInbound(phone);
    if (cached !== null) {
      return windowStatusFromInbound(cached, now);
    }

    const lastInbound = await prisma.conversationLog.findFirst({
      where: { phone, fromMe: false },
      orderBy: { createdAt: 'desc' },
      select: { createdAt: true },
    });

    if (!lastInbound) {
      // Jamais écrit → hors fenêtre (et pas d'opt-in non plus)
      return { status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null };
    }
    if (now.getTime() - lastInbound.createdAt.getTime() < SERVICE_WINDOW_MS) {
      void writeCachedInbound(phone, lastInbound.createdAt.getTime());
    }
    return windowStatusFromInbound(lastInbound.createdAt.getTime(), now);
  } catch (err) {
    logger.error(`checkWindowCompliance(${redactPhone(phone)}) : ${String(err)}`);
    // Base/Redis indisponible : on considère la fenêtre FERMÉE (fail-safe anti-ban)
    return { status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null };
  }
}

// ---------------------------------------------------------------------------
// 4. logConversation — journal durable (audit + alimente les règles 2 & 3)
// ---------------------------------------------------------------------------

/** Entrée du journal de conversation (un message entrant ou sortant). */
export interface ConversationLogInput {
  phone: string;
  /** true = message du bot/commerçant, false = message du client. */
  fromMe: boolean;
  text: string;
  type: string;
  /** true lorsque le message a été bloqué par un garde-fou. */
  blocked?: boolean | undefined;
  blockReason?: string | undefined;
}

/**
 * Enregistre un message dans `conversation_logs` — c'est CE journal qui
 * ouvre la fenêtre de 24 h (messages entrants) et prouve l'opt-in.
 *
 * Volontairement « fire-and-forget » côté appelant : un échec de journal
 * ne doit jamais casser un envoi WhatsApp ni une réponse webhook.
 * Le texte est tronqué (2000 caractères) pour rester léger sur 2G/3G.
 */
export async function logConversation(input: ConversationLogInput): Promise<void> {
  const phone = normalize(input.phone);
  if (!phone) return;
  try {
    await prisma.conversationLog.create({
      data: {
        phone,
        fromMe: input.fromMe,
        text: (input.text ?? "").slice(0, 2000),
        type: input.type,
        blocked: input.blocked ?? false,
        blockReason: input.blockReason ?? null,
      },
    });
    // Message CLIENT : ouvre la fenêtre de 24 h → on alimente le cache
    if (input.fromMe === false) {
      void writeCachedInbound(phone, Date.now());
    }
  } catch (err) {
    logger.warn(`Journal de conversation non enregistré (${redactPhone(phone)}) : ${String(err)}`);
  }
}
