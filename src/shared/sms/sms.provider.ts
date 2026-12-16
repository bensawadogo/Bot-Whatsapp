/**
 * AfriBot — fournisseurs SMS (relais des messages WhatsApp non lus).
 *
 * Interface minimale `SmsProvider.send(to, text)` et trois implémentations :
 *  - `none`           : simulation — journalise, n'envoie RIEN (défaut) ;
 *  - `africastalking` : API Messaging d'Africa's Talking (Afrique de l'Ouest / Est) ;
 *  - `twilio`         : API Messages de Twilio.
 *
 * Aucun de ces adaptateurs n'a été appelé contre un compte réel : ils suivent
 * la documentation publique des deux API. Un envoi réel exige un compte
 * PAYANT chez le fournisseur et ses identifiants dans le .env.
 *
 * Politique de « nouvel essai » (garantie « au plus une fois ») : une erreur
 * n'est `retryable` QUE si le fournisseur a répondu qu'il n'a pas pris le
 * message (429, 5xx, solde insuffisant…) ou si la connexion n'a jamais été
 * établie. Un délai dépassé est AMBIGU (le SMS a peut-être été accepté) :
 * jamais rejoué.
 */
import axios from 'axios';

import { logger } from '../../config/logger';
import { normalizePhone, redactPhone } from '../phone';

export interface SmsProvider {
  /** Nom court du fournisseur (journal, base). */
  readonly name: string;
  /** Envoie un SMS ; renvoie l'identifiant attribué par le fournisseur. */
  send(to: string, text: string): Promise<{ id: string }>;
}

/** Échec d'envoi : `retryable` = le SMS n'est certainement PAS parti. */
export class SmsProviderError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = 'SmsProviderError';
    this.retryable = retryable;
  }
}

/** Réglages SMS (sous-ensemble de `config.sms`, injectable en test). */
export interface SmsProviderSettings {
  provider: 'none' | 'africastalking' | 'twilio';
  senderId?: string | undefined;
  africasTalking: { username?: string | undefined; apiKey?: string | undefined; sandbox: boolean };
  twilio: { accountSid?: string | undefined; authToken?: string | undefined };
}

const HTTP_TIMEOUT_MS = 15_000;
/** Codes réseau où la requête n'a jamais atteint le fournisseur. */
const NOT_CONNECTED_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** Numéro au format E.164 attendu par les fournisseurs : « +22670000000 ». */
export function toE164(phone: string): string {
  return `+${normalizePhone(phone)}`;
}

/** Traduit une erreur axios en SmsProviderError (classement retryable). */
function httpError(provider: string, err: unknown): SmsProviderError {
  if (err instanceof SmsProviderError) return err;
  if (axios.isAxiosError(err)) {
    const status = err.response?.status;
    if (status !== undefined) {
      const retryable = status === 429 || status >= 500;
      return new SmsProviderError(`${provider} : HTTP ${status}`, retryable);
    }
    const code = err.code ?? 'inconnu';
    return new SmsProviderError(`${provider} : erreur réseau ${code}`, NOT_CONNECTED_CODES.has(code));
  }
  return new SmsProviderError(`${provider} : ${String(err)}`, false);
}

// ---------------------------------------------------------------------------
// Simulation (défaut) — aucun envoi
// ---------------------------------------------------------------------------

export class NoopSmsProvider implements SmsProvider {
  readonly name = 'none';
  private counter = 0;

  async send(to: string, text: string): Promise<{ id: string }> {
    this.counter += 1;
    logger.info(`SMS simulé (SMS_PROVIDER=none) vers ${redactPhone(to)} — ${text.length} caractères, rien n'est envoyé`);
    return { id: `noop-${Date.now()}-${this.counter}` };
  }
}

// ---------------------------------------------------------------------------
// Africa's Talking — POST /version1/messaging (x-www-form-urlencoded)
// ---------------------------------------------------------------------------

/** Statuts destinataire acceptés (100 Processed, 101 Sent, 102 Queued). */
const AT_SUCCESS_CODES = new Set([100, 101, 102]);
/** Refus temporaires : 405 InsufficientBalance, 500 InternalServerError, 501 GatewayError, 502 RejectedByGateway. */
const AT_RETRYABLE_CODES = new Set([405, 500, 501, 502]);

interface AfricasTalkingRecipient {
  statusCode?: number;
  status?: string;
  messageId?: string;
}

export class AfricasTalkingSmsProvider implements SmsProvider {
  readonly name = 'africastalking';
  private readonly url: string;

  constructor(
    private readonly username: string,
    private readonly apiKey: string,
    private readonly senderId: string | undefined,
    sandbox: boolean,
  ) {
    this.url = sandbox
      ? 'https://api.sandbox.africastalking.com/version1/messaging'
      : 'https://api.africastalking.com/version1/messaging';
  }

  async send(to: string, text: string): Promise<{ id: string }> {
    const body = new URLSearchParams({ username: this.username, to: toE164(to), message: text });
    if (this.senderId) body.set('from', this.senderId);

    let data: unknown;
    try {
      const response = await axios.post<unknown>(this.url, body.toString(), {
        headers: {
          apiKey: this.apiKey,
          Accept: 'application/json',
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        timeout: HTTP_TIMEOUT_MS,
      });
      data = response.data;
    } catch (err) {
      throw httpError(this.name, err);
    }

    const recipients = (data as { SMSMessageData?: { Recipients?: AfricasTalkingRecipient[] } } | null)
      ?.SMSMessageData?.Recipients;
    const recipient = Array.isArray(recipients) ? recipients[0] : undefined;
    if (!recipient || typeof recipient.statusCode !== 'number') {
      // Réponse 2xx sans destinataire lisible : le SMS a peut-être été pris → pas de nouvel essai.
      throw new SmsProviderError(`${this.name} : réponse sans destinataire exploitable`, false);
    }
    if (!AT_SUCCESS_CODES.has(recipient.statusCode)) {
      throw new SmsProviderError(
        `${this.name} : refus ${recipient.statusCode} (${recipient.status ?? 'inconnu'})`,
        AT_RETRYABLE_CODES.has(recipient.statusCode),
      );
    }
    return { id: recipient.messageId ?? `${this.name}-${Date.now()}` };
  }
}

// ---------------------------------------------------------------------------
// Twilio — POST /2010-04-01/Accounts/{sid}/Messages.json (Basic auth)
// ---------------------------------------------------------------------------

export class TwilioSmsProvider implements SmsProvider {
  readonly name = 'twilio';

  constructor(
    private readonly accountSid: string,
    private readonly authToken: string,
    /** Numéro expéditeur (« +1555… ») ou Messaging Service SID (« MG… »). */
    private readonly sender: string,
  ) {}

  async send(to: string, text: string): Promise<{ id: string }> {
    const body = new URLSearchParams({ To: toE164(to), Body: text });
    if (this.sender.startsWith('MG')) body.set('MessagingServiceSid', this.sender);
    else body.set('From', this.sender);

    let data: unknown;
    try {
      const response = await axios.post<unknown>(
        `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(this.accountSid)}/Messages.json`,
        body.toString(),
        {
          auth: { username: this.accountSid, password: this.authToken },
          headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: HTTP_TIMEOUT_MS,
        },
      );
      data = response.data;
    } catch (err) {
      throw httpError(this.name, err);
    }

    const sid = (data as { sid?: unknown } | null)?.sid;
    if (typeof sid !== 'string' || sid.length === 0) {
      throw new SmsProviderError(`${this.name} : réponse sans identifiant de message`, false);
    }
    return { id: sid };
  }
}

// ---------------------------------------------------------------------------
// Sélection
// ---------------------------------------------------------------------------

/**
 * Construit le fournisseur choisi par `SMS_PROVIDER`. Les identifiants
 * manquants sont déjà refusés au démarrage (config/env.ts) ; par sécurité,
 * un réglage incomplet retombe sur la simulation (jamais d'envoi « à moitié »).
 */
export function createSmsProvider(settings: SmsProviderSettings): SmsProvider {
  switch (settings.provider) {
    case 'africastalking': {
      const { username, apiKey, sandbox } = settings.africasTalking;
      if (username && apiKey) return new AfricasTalkingSmsProvider(username, apiKey, settings.senderId, sandbox);
      break;
    }
    case 'twilio': {
      const { accountSid, authToken } = settings.twilio;
      if (accountSid && authToken && settings.senderId) {
        return new TwilioSmsProvider(accountSid, authToken, settings.senderId);
      }
      break;
    }
    case 'none':
      return new NoopSmsProvider();
  }
  logger.warn(`SMS_PROVIDER=${settings.provider} incomplet — simulation (aucun SMS envoyé)`);
  return new NoopSmsProvider();
}
