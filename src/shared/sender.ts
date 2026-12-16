/**
 * AfriBot — envoi de messages sortants via Evolution API (REST).
 *
 * Tous les messages partent par la Cloud API Meta officielle, relayée par
 * Evolution API (endpoint REST + header apikey). Aucun canal non officiel.
 * Retry automatique : 3 tentatives avec backoff exponentiel (500ms/1s/2s).
 *
 * Formats de payload = Evolution API v2 (à valider contre l'instance réelle,
 * voir TODO.md Phase 0). Les boutons "reply" WhatsApp renvoient leur
 * displayText en message texte : le label doit donc être unique et routable.
 *
 * Les envois bloqués par un garde-fou Meta (opt-in, contenu, fenêtre 24 h,
 * opt-out) sont journalisés et ignorés. `trySendText` / `sendTemplate`
 * renvoient en plus `true` (parti) ou `false` (bloqué) pour les campagnes ;
 * leurs variantes `*Tracked` exposent en plus l'identifiant du message renvoyé
 * par l'API (wamid), nécessaire pour rattacher les accusés de statut Meta.
 */
import axios, { type AxiosInstance } from "axios";

import { config } from "../config/env";
import { logger } from "../config/logger";
import { history } from "./history";
import {
  checkMessageCompliance,
  checkWindowCompliance,
  enforceOptIn,
  isInternalRecipient,
  isMarketingOptedOut,
  logConversation,
  type ContentKind,
} from "./meta.compliance";
import { redactPhone } from "./phone";

// ---------------------------------------------------------------------------
// Types publics
// ---------------------------------------------------------------------------

export interface ListItem {
  title: string;
  description?: string;
  productId: string;
}

export interface Button {
  id: string;
  label: string;
}

/** Paramètre d'un composant de template Cloud API (variables {{1}}, {{2}}…). */
export interface TemplateParameter {
  type: "text";
  text: string;
}

/** Composant d'un envoi de template Cloud API (corps, en-tête, boutons). */
export interface TemplateSendComponent {
  type: "body" | "header" | "button";
  parameters: TemplateParameter[];
  sub_type?: "quick_reply" | "url";
  index?: string;
}

/**
 * Envoi d'un template Meta APPROUVÉ (WhatsApp Manager). Seul ce type de
 * message peut partir HORS fenêtre de service de 24 h.
 */
export interface TemplateMessage {
  /** Nom exact du template approuvé côté Meta (ex: « relance_clients_fr »). */
  name: string;
  /** Code langue du template (ex: « fr », « en_US »). */
  language: string;
  components: TemplateSendComponent[];
  /** MARKETING → le contact ne doit pas s'être désinscrit (STOP). */
  category: "MARKETING" | "UTILITY";
}

/**
 * Résultat d'un envoi « tracké » : `delivered` = parti (false = bloqué par un
 * garde-fou Meta) ; `messageId` = identifiant du message renvoyé par l'API
 * (absent si la réponse n'en contient pas — jamais bloquant).
 */
export interface SendOutcome {
  delivered: boolean;
  messageId?: string | undefined;
}

/** Document joint à envoyer (contenu binaire, transmis en base64). */
export interface OutgoingDocument {
  data: Buffer;
  /** Nom affiché dans WhatsApp (ex : « recu-ab12cd34.pdf »). */
  fileName: string;
  /** Type MIME (ex : « application/pdf »). */
  mimetype: string;
  caption?: string | undefined;
}

/** Longueur maximale d'un identifiant de message accepté (garde-fou sur la réponse). */
const MAX_MESSAGE_ID_LENGTH = 255;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function asMessageId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const id = value.trim();
  return id.length > 0 && id.length <= MAX_MESSAGE_ID_LENGTH ? id : undefined;
}

/**
 * Extrait l'identifiant du message (wamid) de la réponse d'Evolution API.
 * Extraction TOLÉRANTE : ne lève jamais, renvoie `undefined` si absent.
 * Formes sondées (réponse Evolution v2 / Cloud API brute), dans cet ordre :
 *  - `key.id`            (Evolution v2 : sendText / sendTemplate / sendMedia…)
 *  - `messages[0].id`    (réponse Cloud API Meta relayée telle quelle)
 *  - `data.key.id`       (réponse encapsulée dans `data`)
 * On ignore volontairement `id` / `messageId` à la racine : chez Evolution ils
 * peuvent désigner l'identifiant INTERNE de la base, pas le wamid WhatsApp.
 */
export function extractMessageId(response: unknown): string | undefined {
  const root = asRecord(response);
  if (!root) return undefined;
  const messages = Array.isArray(root.messages) ? root.messages : [];
  return (
    asMessageId(asRecord(root.key)?.id) ??
    asMessageId(asRecord(messages[0])?.id) ??
    asMessageId(asRecord(asRecord(root.data)?.key)?.id)
  );
}

// ---------------------------------------------------------------------------
// Client HTTP Evolution API avec retry
// ---------------------------------------------------------------------------

export class MessageSender {
  private readonly http: AxiosInstance;
  private static readonly MAX_RETRIES = 3;

  constructor() {
    this.http = axios.create({
      baseURL: config.evolution.apiUrl,
      headers: { apikey: config.evolution.apiKey, "Content-Type": "application/json" },
      timeout: 10_000,
    });
  }

  /**
   * POST avec retry (3 tentatives, backoff exponentiel).
   * Ne retry QUE sur : 5xx (erreur serveur), 429 (rate limit), timeout réseau.
   * Lance une erreur après épuisement des tentatives.
   */
  private async postWithRetry<T>(path: string, payload: unknown): Promise<T> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= MessageSender.MAX_RETRIES; attempt++) {
      try {
        const response = await this.http.post<T>(path, payload);
        return response.data;
      } catch (err) {
        lastError = err;
        const isRetryable =
          axios.isAxiosError(err) &&
          ((err.response?.status !== undefined && err.response.status >= 500) ||
            err.response?.status === 429 ||
            err.code === "ECONNABORTED" ||
            err.code === "ETIMEDOUT");
        if (!isRetryable || attempt >= MessageSender.MAX_RETRIES) {
          throw err;
        }
        logger.warn(`Evolution API ${path} — tentative ${attempt}/${MessageSender.MAX_RETRIES} échouée (retry)`);
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** (attempt - 1)));
      }
    }
    throw new Error(`Evolution API ${path} : échec après ${MessageSender.MAX_RETRIES} tentatives (${String(lastError)})`);
  }

  /**
   * Enregistre un message sortant dans l'historique + le journal durable.
   * Un échec d'historique ne doit JAMAIS casser l'envoi WhatsApp.
   */
  private async record(to: string, text: string, type: string): Promise<void> {
    try {
      await history.append(to, { fromMe: true, text: text.slice(0, 500), type });
    } catch (err) {
      logger.warn(`Historique sortant non enregistré pour ${redactPhone(to)} : ${String(err)}`);
    }
    await logConversation({ phone: to, fromMe: true, text, type }).catch((err: unknown) => {
      logger.warn(`Journal de conversation sortant non enregistré (${redactPhone(to)}) : ${String(err)}`);
    });
  }

  /** Lance `record()` sans bloquer l'envoi (erreurs journalisées, jamais propagées). */
  private recordInBackground(to: string, text: string, type: string): void {
    this.record(to, text, type).catch((err: unknown) => {
      logger.warn(`Enregistrement du message sortant impossible (${redactPhone(to)}) : ${String(err)}`);
    });
  }

  /**
   * Garde-fous Meta avant CHAQUE envoi libre (MODULE 5.1).
   *
   * Deux catégories de destinataires (règle Meta : la fenêtre de 24 h et
   * l'opt-in concernent les CLIENTS, pas l'équipe du commerçant) :
   *  - interne (MERCHANT_PHONE, numéro de notification du dashboard, livreur
   *    actif) → envoi autorisé sans fenêtre (relation professionnelle).
   *  - client → opt-in, puis contrôle du contenu, puis fenêtre de service :
   *      IN_WINDOW  → messages libres (gratuits)
   *      OUT_WINDOW → SEULS les templates approuvés (voir `sendTemplate`)
   *
   * @param kind 'service' = message libre ; 'catalog' = données catalogue
   *             (pas de filtre lexical, mais opt-in + fenêtre maintenus).
   * @returns true si l'envoi est autorisé.
   */
  private async isSendAllowed(to: string, text: string, kind: Exclude<ContentKind, "template">): Promise<boolean> {
    if (await isInternalRecipient(to)) return true;

    const optIn = await enforceOptIn(to);
    if (!optIn) {
      logger.warn(`Message bloqué — pas d'opt-in de ${redactPhone(to)}`);
      return false;
    }

    const content = checkMessageCompliance(text, kind);
    if (!content.valid) {
      logger.warn(`Message non conforme bloqué (${redactPhone(to)}) : ${content.reason ?? "contenu refusé"}`);
      return false;
    }

    const window = await checkWindowCompliance(to);
    if (window.status === "OUT_WINDOW") {
      logger.warn(
        `Message hors fenêtre bloqué — utiliser un template (${redactPhone(to)}, dernier message client : ${
          window.lastInboundAt?.toISOString() ?? "aucun"
        })`,
      );
      return false;
    }
    return true;
  }

  /**
   * Garde-fous d'un template APPROUVÉ : la fenêtre 24 h est levée (c'est la
   * raison d'être d'un template), mais l'opt-in, l'opt-out marketing et le
   * contrôle de contenu des variables restent obligatoires.
   */
  private async isTemplateAllowed(to: string, template: TemplateMessage): Promise<boolean> {
    if (template.name.trim().length === 0) {
      logger.warn(`Template sans nom refusé (${redactPhone(to)})`);
      return false;
    }
    if (!(await enforceOptIn(to))) {
      logger.warn(`Template bloqué — pas d'opt-in de ${redactPhone(to)}`);
      return false;
    }
    if (template.category === "MARKETING" && (await isMarketingOptedOut(to))) {
      logger.warn(`Template marketing bloqué — ${redactPhone(to)} s'est désinscrit (STOP)`);
      return false;
    }
    const variables = templateVariables(template).join("\n");
    if (variables.trim().length > 0) {
      const content = checkMessageCompliance(variables, "template");
      if (!content.valid) {
        logger.warn(`Variables de template non conformes (${redactPhone(to)}) : ${content.reason ?? "refusé"}`);
        return false;
      }
    }
    return true;
  }

  /** Envoie un texte libre (message de service). */
  async sendText(to: string, text: string): Promise<void> {
    await this.trySendText(to, text);
  }

  /** Comme `sendText`, mais renvoie false si un garde-fou Meta a bloqué l'envoi. */
  async trySendText(to: string, text: string): Promise<boolean> {
    return (await this.trySendTextTracked(to, text)).delivered;
  }

  /** Comme `trySendText`, et expose l'identifiant du message renvoyé par l'API. */
  async trySendTextTracked(to: string, text: string): Promise<SendOutcome> {
    if (!(await this.isSendAllowed(to, text, "service"))) return { delivered: false };
    const response = await this.postWithRetry<unknown>(`/message/sendText/${config.evolution.instanceName}`, {
      number: to,
      text,
    });
    this.recordInBackground(to, text, "text");
    return sentOutcome(response);
  }

  /**
   * Texte composé de DONNÉES CATALOGUE (fiche produit sans photo) : pas de
   * filtre lexical sur les noms/descriptions saisis par le commerçant ;
   * opt-in et fenêtre 24 h restent appliqués.
   */
  async sendCatalogText(to: string, text: string): Promise<void> {
    if (!(await this.isSendAllowed(to, text, "catalog"))) return;
    await this.postWithRetry(`/message/sendText/${config.evolution.instanceName}`, {
      number: to,
      text,
    });
    this.recordInBackground(to, text, "text");
  }

  /**
   * Envoie un VRAI template Cloud API via Evolution
   * (`POST /message/sendTemplate/{instance}` : name, language, components).
   * Seul envoi autorisé hors fenêtre de 24 h.
   */
  async sendTemplate(to: string, template: TemplateMessage): Promise<boolean> {
    return (await this.sendTemplateTracked(to, template)).delivered;
  }

  /** Comme `sendTemplate`, et expose l'identifiant du message renvoyé par l'API. */
  async sendTemplateTracked(to: string, template: TemplateMessage): Promise<SendOutcome> {
    if (!(await this.isTemplateAllowed(to, template))) return { delivered: false };
    const response = await this.postWithRetry<unknown>(`/message/sendTemplate/${config.evolution.instanceName}`, {
      number: to,
      name: template.name,
      language: template.language,
      components: template.components,
    });
    this.recordInBackground(to, `[template ${template.name}] ${templateVariables(template).join(" | ")}`, "template");
    return sentOutcome(response);
  }

  /** Photo produit (+ légende issue du catalogue). */
  async sendImage(to: string, imageUrl: string, caption?: string): Promise<void> {
    if (!(await this.isSendAllowed(to, caption ?? imageUrl, "catalog"))) return;
    await this.postWithRetry(`/message/sendMedia/${config.evolution.instanceName}`, {
      number: to,
      mediatype: "image",
      media: imageUrl,
      ...(caption !== undefined && { caption }),
    });
    this.recordInBackground(to, caption ?? imageUrl, "image");
  }

  /**
   * Document joint (ex : reçu PDF), envoyé en base64 via
   * `POST /message/sendMedia/{instance}` (mediatype « document ») : aucun
   * hébergement de fichier nécessaire. Message de SERVICE : opt-in, contrôle
   * de la légende et fenêtre 24 h appliqués comme pour un texte.
   * @returns true si parti, false si bloqué par un garde-fou Meta.
   */
  async sendDocument(to: string, document: OutgoingDocument): Promise<boolean> {
    const label = document.caption ?? document.fileName;
    if (!(await this.isSendAllowed(to, label, "service"))) return false;
    await this.postWithRetry(`/message/sendMedia/${config.evolution.instanceName}`, {
      number: to,
      mediatype: "document",
      mimetype: document.mimetype,
      fileName: document.fileName,
      media: document.data.toString("base64"),
      ...(document.caption !== undefined && { caption: document.caption }),
    });
    this.recordInBackground(to, `[document ${document.fileName}] ${document.caption ?? ""}`.trim(), "document");
    return true;
  }

  /** Liste de produits (données catalogue). */
  async sendList(to: string, title: string, items: ListItem[]): Promise<void> {
    if (!(await this.isSendAllowed(to, title, "catalog"))) return;
    const payload = {
      number: to,
      title,
      description: "Répondez avec le numéro du produit pour voir le détail.",
      buttonText: "Voir",
      footerText: "AfriBot",
      sections: [
        {
          title: "Produits",
          rows: items.map((item) => ({
            rowId: item.productId,
            title: item.title,
            ...(item.description !== undefined && { description: item.description }),
          })),
        },
      ],
    };
    await this.postWithRetry(`/message/sendList/${config.evolution.instanceName}`, payload);
    this.recordInBackground(to, `${title} (${items.length} produits)`, "list");
  }

  /** Boutons de réponse rapide. */
  async sendButtons(to: string, text: string, buttons: Button[]): Promise<void> {
    if (!(await this.isSendAllowed(to, text, "service"))) return;
    const payload = {
      number: to,
      title: "AfriBot",
      message: text,
      footerText: "AfriBot",
      buttons: buttons.map((button) => ({
        buttonText: { displayText: button.label },
        type: "reply",
        displayText: button.label,
      })),
    };
    await this.postWithRetry(`/message/sendButtons/${config.evolution.instanceName}`, payload);
    this.recordInBackground(to, text, "buttons");
  }
}

/** Résultat d'un envoi parti : `messageId` n'est présent que si l'API en a renvoyé un. */
function sentOutcome(response: unknown): SendOutcome {
  const messageId = extractMessageId(response);
  return messageId === undefined ? { delivered: true } : { delivered: true, messageId };
}

/** Valeurs textuelles des variables d'un template (contrôle de contenu, journal). */
function templateVariables(template: TemplateMessage): string[] {
  return template.components.flatMap((component) => component.parameters.map((p) => p.text));
}

export const messageSender = new MessageSender();
