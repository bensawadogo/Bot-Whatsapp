/**
 * AfriBot — module escalade agent humain via Chatwoot (REST, pas de SDK).
 *
 * Escalade : retrouve/crée le contact Chatwoot du client, crée une
 * conversation ouverte, y transfère l'historique conversationnel (Redis),
 * puis relaie les messages du client jusqu'à la reprise par le bot.
 * L'agent répond depuis l'interface Chatwoot (proxifiée par Nginx /chatwoot/).
 */
import axios, { type AxiosInstance } from 'axios';

import { logger } from '../../config/logger';
import { config } from '../../config/env';
import { history } from '../../shared/history';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import { configService } from '../../shared/config.service';
import { messageSender } from '../../shared/sender';
import { redactPhone } from '../../shared/phone';
import { EscalationReason } from './agent.types';

/** Client REST minimal Chatwoot (API v1 — self-hosted, retry 3 × backoff). */
class ChatwootClient {
  private readonly http: AxiosInstance;
  private static readonly MAX_RETRIES = 3;

  constructor() {
    this.http = axios.create({
      baseURL: config.chatwoot.url ?? '',
      headers: {
        'Content-Type': 'application/json',
        api_access_token: config.chatwoot.apiKey ?? '',
      },
      timeout: 10_000,
    });
  }

  private get base(): string {
    return `/api/v1/accounts/${config.chatwoot.accountId ?? 1}`;
  }

  private async retry<T>(fn: () => Promise<T>, path: string): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= ChatwootClient.MAX_RETRIES; attempt++) {
      try {
        return await fn();
      } catch (err) {
        lastError = err;
        logger.warn(`Chatwoot ${path} — tentative ${attempt}/${ChatwootClient.MAX_RETRIES} échouée`);
        if (attempt < ChatwootClient.MAX_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
        }
      }
    }
    throw new Error(`Chatwoot ${path} : échec après ${ChatwootClient.MAX_RETRIES} tentatives (${String(lastError)})`);
  }

  /** Recherche d'un contact par numéro de téléphone (retourne l'id ou null). */
  async searchContact(phone: string): Promise<number | null> {
    return this.retry(async () => {
      const response = await this.http.get<{ payload?: { id: number }[] }>(`${this.base}/contacts/search`, {
        params: { q: phone },
      });
      const match = response.data.payload?.find((contact) => contact.id);
      return match?.id ?? null;
    }, '/contacts/search');
  }

  /** Crée un contact avec le numéro WhatsApp du client. */
  async createContact(phone: string): Promise<number> {
    return this.retry(async () => {
      const response = await this.http.post<{ payload: { contact: { id: number } } }>(`${this.base}/contacts`, {
        inbox_id: config.chatwoot.inboxId ?? 1,
        name: `Client ${phone}`,
        phone_number: phone,
      });
      return response.data.payload.contact.id;
    }, '/contacts');
  }

  /** Crée une conversation ouverte dans l'inbox. */
  async createConversation(contactId: number): Promise<number> {
    return this.retry(async () => {
      const response = await this.http.post<{ id: number }>(`${this.base}/conversations`, {
        inbox_id: config.chatwoot.inboxId ?? 1,
        contact_id: contactId,
        status: 'open',
      });
      return response.data.id;
    }, '/conversations');
  }

  /** Envoie un message (incoming = client, outgoing = bot/agent). */
  async sendMessage(conversationId: number, content: string, messageType: 'incoming' | 'outgoing'): Promise<void> {
    await this.retry(async () => {
      await this.http.post(`${this.base}/conversations/${conversationId}/messages`, {
        content,
        message_type: messageType,
      });
    }, `/conversations/${conversationId}/messages`);
  }
}

/** Chatwoot utilisable (URL, clé, compte et inbox renseignés). */
function isChatwootConfigured(): boolean {
  const cw = config.chatwoot;
  return Boolean(cw.url && cw.apiKey && cw.accountId && cw.inboxId);
}

export class AgentModule {
  private readonly chatwoot = new ChatwootClient();

  /** Point d'entrée du module : relaye les messages du client à l'agent. */
  async handle(phone: string, message: string): Promise<void> {
    const session = await sessionManager.getSession(phone);
    const conversationId = session.chatwootConversationId;
    if (!conversationId) {
      // Conversation absente (escalade précédente en échec) : on re-tente —
      // sans Chatwoot, escalateToHuman informe le client et repasse IDLE.
      await this.escalateToHuman(phone, EscalationReason.BOT_STUCK);
      return;
    }
    // Relais du message client vers Chatwoot (message_type incoming), sans réponse auto
    try {
      await this.chatwoot.sendMessage(conversationId, message.slice(0, 2000), 'incoming');
    } catch (err) {
      logger.error(`Relais Chatwoot ${redactPhone(phone)} échoué : ${String(err)}`);
    }
  }

  /**
   * Escalade vers un agent humain.
   *  - Chatwoot non configuré → le client est informé (recontact par le
   *    commerçant), le commerçant est prévenu, la session repasse IDLE : le
   *    client n'est jamais laissé dans un état où ses messages se perdent.
   *  - Conversation déjà ouverte → simple relance de l'agent (l'historique
   *    n'est PAS renvoyé à chaque « aide »).
   *  - Sinon → contact + conversation + historique + alerte agent.
   */
  async escalateToHuman(phone: string, reason: EscalationReason): Promise<void> {
    if (!isChatwootConfigured()) {
      logger.warn(`Escalade ${redactPhone(phone)} (${reason}) : Chatwoot non configuré — client informé, retour au bot`);
      await this.fallbackWithoutAgent(phone, reason);
      return;
    }

    await sessionManager.setState(phone, ConversationStateEnum.AGENT_ESCALATION);
    const session = await sessionManager.getSession(phone);
    if (session.chatwootConversationId) {
      await this.remindAgent(phone, session.chatwootConversationId, reason);
      return;
    }
    await this.openConversation(phone, reason);
  }

  /** Conversation déjà ouverte : relance l'agent, rassure le client. */
  private async remindAgent(phone: string, conversationId: number, reason: EscalationReason): Promise<void> {
    try {
      await this.chatwoot.sendMessage(
        conversationId,
        `Le client demande à nouveau un agent humain (raison : ${reason}).`,
        'outgoing',
      );
      await this.notifyAgent(conversationId);
    } catch (err) {
      logger.error(`Relance agent (conversation #${conversationId}) échouée : ${String(err)}`);
    }
    await this.sendSafely(phone, 'Un conseiller a déjà été prévenu, il vous répond ici dès que possible.');
  }

  /** Nouvelle escalade : contact + conversation + historique + alerte. */
  private async openConversation(phone: string, reason: EscalationReason): Promise<void> {
    try {
      // 1. Retrouver ou créer le contact Chatwoot
      let contactId = await this.chatwoot.searchContact(phone);
      if (!contactId) {
        contactId = await this.chatwoot.createContact(phone);
      }

      // 2. Créer la conversation ouverte
      const createdId = await this.chatwoot.createConversation(contactId);
      await sessionManager.updateSession(phone, {
        chatwootContactId: contactId,
        chatwootConversationId: createdId,
      });

      // 3. Message d'ouverture avec la raison
      await this.chatwoot.sendMessage(
        createdId,
        `Conversation escaladée vers un agent humain.\nRaison : ${reason}\nClient WhatsApp : ${phone}`,
        'outgoing',
      );

      // 4. Transférer l'historique conversationnel au thread Chatwoot
      await this.sendHistoryToConversation(phone, createdId);

      // 5. Alerter l'agent (n8n ou log)
      await this.notifyAgent(createdId);
    } catch (err) {
      logger.error(`Escalade Chatwoot pour ${redactPhone(phone)} échouée : ${String(err)}`);
      await this.fallbackWithoutAgent(phone, reason);
      return;
    }
    await this.sendSafely(phone, 'Un conseiller a été prévenu et va vous répondre ici très vite.');
  }

  /**
   * Pas d'agent joignable : message au client (avec horaires si connus),
   * alerte au commerçant, retour à l'état IDLE.
   */
  private async fallbackWithoutAgent(phone: string, reason: EscalationReason): Promise<void> {
    await sessionManager.setState(phone, ConversationStateEnum.IDLE);
    const hours = await this.openingHoursHint();
    await this.sendSafely(
      phone,
      [
        'Aucun conseiller n’est disponible dans l’immédiat.',
        `Le commerçant vous recontactera dès que possible${hours}.`,
        'En attendant, tapez « menu » pour continuer avec le bot.',
      ].join('\n'),
    );
    try {
      const merchantPhone = await configService.getNotifyPhone();
      if (merchantPhone) {
        await messageSender.sendText(merchantPhone, `📞 Un client demande à parler à un humain (${reason}) : ${phone}`);
      }
    } catch (err) {
      logger.warn(`Alerte commerçant (escalade sans Chatwoot) échouée : ${String(err)}`);
    }
  }

  /** « (horaires : 09h — 18h) » si configurés, sinon chaîne vide. */
  private async openingHoursHint(): Promise<string> {
    try {
      const cfg = await configService.getConfig();
      if (cfg.openHour === undefined || cfg.closeHour === undefined) return '';
      const pad = (h: number): string => String(h).padStart(2, '0');
      return ` (horaires : ${pad(cfg.openHour)}h — ${pad(cfg.closeHour)}h)`;
    } catch {
      return '';
    }
  }

  /** Envoi « best effort » au client : l'échec est logué, jamais propagé. */
  private async sendSafely(phone: string, text: string): Promise<void> {
    try {
      await messageSender.sendText(phone, text);
    } catch (err) {
      logger.warn(`Envoi WhatsApp à ${redactPhone(phone)} échoué : ${String(err)}`);
    }
  }

  /** Transfère l'historique Redis du client dans la conversation Chatwoot. */
  private async sendHistoryToConversation(phone: string, conversationId: number): Promise<void> {
    const entries = await history.get(phone);
    if (entries.length === 0) {
      await this.chatwoot.sendMessage(conversationId, '(Aucun historique disponible)', 'outgoing');
      return;
    }
    // Les entrées sont les plus récentes en premier → inversion pour l'ordre chronologique
    const chronological = [...entries].reverse();
    for (const entry of chronological) {
      const prefix = entry.fromMe ? 'Bot 🤖' : 'Client 👤';
      await this.chatwoot.sendMessage(conversationId, `${prefix} : ${entry.text.slice(0, 1000)}`, 'outgoing');
    }
  }

  /** Notifie l'agent qu'une nouvelle conversation attend une réponse. */
  async notifyAgent(conversationId: number): Promise<void> {
    const { url, apiKey } = config.n8n;
    if (url && apiKey) {
      try {
        await axios.post(
          `${url}/webhook/afribot-escalade`,
          { conversationId, source: 'afribot', at: new Date().toISOString() },
          { headers: { 'X-N8N-API-KEY': String(apiKey) }, timeout: 5000 },
        );
        return;
      } catch (err) {
        logger.warn(`Alerte agent via n8n échouée : ${String(err)}`);
      }
    }
    logger.warn(`Nouvelle escalade — conversation Chatwoot #${conversationId} (configurer n8n pour l'alerte)`);
  }

  /** Reprise de main : retour au bot + nettoyage des liens Chatwoot. */
  async resolveEscalation(phone: string): Promise<void> {
    await sessionManager.updateSession(phone, {
      chatwootConversationId: undefined,
      chatwootContactId: undefined,
    });
    await sessionManager.setState(phone, ConversationStateEnum.IDLE);
    logger.info(`Escalade clôturée pour ${redactPhone(phone)} — retour au bot`);
  }
}
