/**
 * AfriBot — ConversationRouter (machine à états).
 *
 * Aiguille chaque message entrant vers le module métier correspondant à
 * l'état de session courant (voir docs/ARCHITECTURE.md — diagramme d'états).
 * Gère aussi les mots-clés globaux disponibles dans tous les états et la
 * détection de blocage : 3 messages non compris consécutifs → escalade humain.
 *
 * Les messages d'un même numéro sont traités SÉQUENTIELLEMENT (file par
 * téléphone) : le webhook lance `route()` sans attendre, deux messages
 * rapprochés ne doivent pas lire/écrire la session en parallèle.
 */
import { logger } from '../config/logger';
import { CatalogModule } from '../modules/catalog/catalog.module';
import { OrderModule } from '../modules/orders/order.module';
import { PaymentModule } from '../modules/payments/payment.module';
import { AgentModule } from '../modules/agents/agent.module';
import { EscalationReason } from '../modules/agents/agent.types';
import { deliveryModule } from '../modules/delivery/delivery.module';
import { isRegisteredLivreur } from '../modules/delivery/delivery.service';
import * as guidedOnboarding from '../modules/onboarding/guided.onboarding';
import { configService } from './config.service';
import { messageSender } from './sender';
import { ConversationStateEnum, sessionManager, type ConversationState } from './session';
import { isShopOpen } from './businessHours';
import { normalizePhone, redactPhone, samePhone } from './phone';
import { handleOptOutKeyword } from './meta.compliance';
import { LANGUAGE_NAMES, languageFromChoice, languageMenu, t, type Lang } from './i18n';
import { resolveLanguage, setLanguage } from './i18n/language.service';
import {
  KEYWORDS_CANCEL,
  KEYWORDS_ESCALATION,
  KEYWORDS_INTENT_CATALOG,
  KEYWORDS_INTENT_ORDER,
  KEYWORDS_INTENT_PAYMENT,
  KEYWORDS_LANGUAGE,
  KEYWORDS_MENU,
  KEYWORD_ONBOARDING,
  isKeyword,
  normalizeInput,
} from './keywords';

/** Intentions détectées à l'état IDLE (premier message de la conversation). */
type Intent = 'CATALOG' | 'ORDER' | 'PAYMENT' | 'UNKNOWN';

/** Nombre de messages non compris consécutifs avant escalade (docs/TODO.md Phase 3). */
const MAX_UNKNOWN_BEFORE_ESCALATION = 3;

/** Message entrant prêt à être aiguillé. */
interface IncomingContext {
  phone: string;
  text: string;
  normalized: string;
  session: ConversationState;
  /** Langue du client (session → base → défaut commerçant → français). */
  lang: Lang;
}

type StateHandler = (ctx: IncomingContext) => Promise<void>;

/** États dont un flow métier gère lui-même « annuler » (commande, paiement, agent). */
const STATES_HANDLING_CANCEL: ReadonlySet<ConversationStateEnum> = new Set([
  ConversationStateEnum.ORDERING,
  ConversationStateEnum.AWAITING_PAYMENT,
  ConversationStateEnum.AGENT_ESCALATION,
]);

export class ConversationRouter {
  /** File séquentielle par numéro (normalisé) — nettoyée en fin de traitement. */
  private readonly queues = new Map<string, Promise<void>>();

  /** Table de dispatch : état de session → handler. */
  private readonly stateHandlers: Partial<Record<ConversationStateEnum, StateHandler>> = {
    [ConversationStateEnum.IDLE]: (ctx) => this.handleIdle(ctx.phone, ctx.normalized, ctx.text, ctx.lang),
    [ConversationStateEnum.BROWSING_CATALOG]: async (ctx) => {
      await sessionManager.resetUnknownCount(ctx.phone);
      await this.catalog.handle(ctx.phone, ctx.text);
    },
    [ConversationStateEnum.ORDERING]: async (ctx) => {
      await sessionManager.resetUnknownCount(ctx.phone);
      await this.order.handle(ctx.phone, ctx.text, ctx.session);
    },
    [ConversationStateEnum.AWAITING_PAYMENT]: async (ctx) => {
      await sessionManager.resetUnknownCount(ctx.phone);
      await this.payment.handle(ctx.phone, ctx.text, ctx.session);
    },
    [ConversationStateEnum.COMPLETED]: async (ctx) => {
      // Remerciement puis retour à l'accueil
      await messageSender.sendText(ctx.phone, t(ctx.lang, 'router.completed'));
      await sessionManager.setState(ctx.phone, ConversationStateEnum.IDLE);
    },
    [ConversationStateEnum.AGENT_ESCALATION]: (ctx) => this.agent.handle(ctx.phone, ctx.text),
    [ConversationStateEnum.CHOOSING_LANGUAGE]: (ctx) => this.handleLanguageChoice(ctx.phone, ctx.normalized, ctx.lang),
  };

  constructor(
    private readonly catalog = new CatalogModule(),
    private readonly order = new OrderModule(),
    private readonly payment = new PaymentModule(),
    private readonly agent = new AgentModule(),
  ) {}

  /**
   * Point d'entrée unique : route le message selon l'état de session.
   * Appelé par le WebhookController après validation de la signature.
   * Sérialisé par numéro ; l'échec d'un message ne bloque pas les suivants.
   */
  async route(phone: string, text: string, type: string): Promise<void> {
    const key = normalizePhone(phone) || phone;
    const previous = this.queues.get(key) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(() => this.process(phone, text, type));
    this.queues.set(key, current);
    try {
      await current;
    } finally {
      if (this.queues.get(key) === current) this.queues.delete(key);
    }
  }

  /** Traitement d'UN message (appelé uniquement via la file de `route`). */
  private async process(phone: string, text: string, type: string): Promise<void> {
    const normalized = normalizeInput(text);

    // 0. Flux hors machine à états client : livreur, onboarding, commerçant.
    if (await this.handleSpecialSenders(phone, text, normalized)) return;

    // 0bis. Désinscription marketing (STOP) : prioritaire sur tout état, y compris une commande en cours.
    if (await handleOptOutKeyword(phone, text)) {
      await messageSender.sendText(phone, t(await resolveLanguage(phone), 'router.optOut'));
      return;
    }

    // 1. Mots-clés globaux — prioritaires sur l'état courant
    const session = await sessionManager.getSession(phone);
    const lang = await resolveLanguage(phone, session);
    if (await this.handleGlobalCommand(phone, normalized, session, lang)) return;

    // 2. Routage selon l'état courant
    logger.debug(`Routage ${redactPhone(phone)} [${session.state}] type=${type || 'text'}`);

    // 2bis. Horaires commerçant : à l'état IDLE hors heures, message « fermé ».
    // Un flow déjà engagé (commande en cours, escalade...) n'est jamais coupé.
    if (session.state === ConversationStateEnum.IDLE) {
      const merchantConfig = await configService.getConfig();
      if (!isShopOpen(new Date(), merchantConfig)) {
        await this.sendClosedMessage(phone, merchantConfig, lang);
        return;
      }
    }

    const handler = this.stateHandlers[session.state];
    if (!handler) {
      logger.warn(`État inattendu ${session.state} pour ${redactPhone(phone)} — retour à l'accueil`);
      await sessionManager.setState(phone, ConversationStateEnum.IDLE);
      await this.sendMainMenu(phone, lang);
      return;
    }
    await handler({ phone, text, normalized, session, lang });
  }

  /**
   * Expéditeurs hors parcours client. Retourne true si le message est traité.
   *  - LIVREUR (MODULE 1.3) : OUI/NON/LIVRÉ → DeliveryModule, jamais d'état client.
   *  - Onboarding commerçant guidé (MODULE 4 — chemin B) : « ACTIVER » / ONBOARDING_*.
   *  - COMMERÇANT : « VALIDER 1a2b3c4d » / « REFUSER 1a2b3c4d » (MODULE 2, mode B).
   */
  private async handleSpecialSenders(phone: string, text: string, normalized: string): Promise<boolean> {
    if (await this.isLivreur(phone)) {
      logger.debug(`Message livreur ${redactPhone(phone)} → DeliveryModule`);
      await deliveryModule.handleLivreurResponse(phone, text);
      return true;
    }

    const currentSession = await sessionManager.getSession(phone);
    if (normalized === KEYWORD_ONBOARDING || guidedOnboarding.isOnboardingState(currentSession.state)) {
      await guidedOnboarding.handle(phone, text);
      return true;
    }

    if (/valid[ae]r|refus[ae]r/i.test(text)) {
      const notifyPhone = await configService.getNotifyPhone();
      if (samePhone(phone, notifyPhone)) {
        return this.payment.handleMerchantValidation(phone, text);
      }
    }
    return false;
  }

  /** Commandes globales (menu / langue / agent / annuler). Retourne true si traitée. */
  private async handleGlobalCommand(
    phone: string,
    normalized: string,
    session: ConversationState,
    lang: Lang,
  ): Promise<boolean> {
    if (isKeyword(normalized, KEYWORDS_MENU)) {
      await sessionManager.setState(phone, ConversationStateEnum.IDLE);
      await sessionManager.resetUnknownCount(phone);
      await this.sendMainMenu(phone, lang);
      return true;
    }
    if (isKeyword(normalized, KEYWORDS_LANGUAGE)) {
      await sessionManager.setState(phone, ConversationStateEnum.CHOOSING_LANGUAGE);
      await sessionManager.resetUnknownCount(phone);
      await messageSender.sendText(phone, languageMenu(lang));
      return true;
    }
    if (isKeyword(normalized, KEYWORDS_ESCALATION)) {
      await this.agent.escalateToHuman(phone, EscalationReason.USER_REQUEST);
      return true;
    }
    // « annuler » hors commande/paiement/agent : rien à annuler → accueil.
    if (isKeyword(normalized, KEYWORDS_CANCEL) && !STATES_HANDLING_CANCEL.has(session.state)) {
      await sessionManager.setState(phone, ConversationStateEnum.IDLE);
      await sessionManager.resetUnknownCount(phone);
      await messageSender.sendText(phone, t(lang, 'router.nothingToCancel'));
      return true;
    }
    return false;
  }

  /**
   * État CHOOSING_LANGUAGE : le client répond 1 (Français), 2 (Mooré) ou
   * 3 (Dioula). Choix enregistré (base + session) puis menu d'accueil dans
   * la nouvelle langue. Toute autre réponse ré-affiche le menu « langue ».
   */
  private async handleLanguageChoice(phone: string, normalized: string, lang: Lang): Promise<void> {
    const chosen = languageFromChoice(normalized);
    if (!chosen) {
      await messageSender.sendText(phone, `${t(lang, 'language.invalid')}\n\n${languageMenu(lang)}`);
      return;
    }
    await setLanguage(phone, chosen);
    await sessionManager.setState(phone, ConversationStateEnum.IDLE);
    await sessionManager.resetUnknownCount(phone);
    await messageSender.sendText(phone, t(chosen, 'language.changed', { language: LANGUAGE_NAMES[chosen] }));
    await this.sendMainMenu(phone, chosen);
  }

  /**
   * État IDLE : détection d'intention sur le premier message.
   * CATALOG → BROWSING_CATALOG ; ORDER/PAYMENT → guidance ;
   * UNKNOWN → menu d'accueil + compteur de blocage (3 → escalade).
   */
  private async handleIdle(phone: string, normalized: string, text: string, lang: Lang): Promise<void> {
    const intent = this.detectIntent(normalized);

    if (intent === 'CATALOG') {
      await sessionManager.setState(phone, ConversationStateEnum.BROWSING_CATALOG);
      await sessionManager.resetUnknownCount(phone);
      // Texte brut : le module catalogue décide liste complète vs recherche.
      await this.catalog.handle(phone, text);
      return;
    }
    if (intent === 'ORDER' || intent === 'PAYMENT') {
      await sessionManager.resetUnknownCount(phone);
      await messageSender.sendText(phone, t(lang, 'router.orderHint'));
      return;
    }

    // Feedback de livraison (« REÇU » / « PROBLÈME ») après une livraison —
    // consommé silencieusement (MODULE 1, boucle de clôture).
    const feedbackConsumed = await deliveryModule.handleCustomerDeliveryFeedback(phone, text);
    if (feedbackConsumed) {
      await sessionManager.resetUnknownCount(phone);
      return;
    }

    // Message non compris : menu d'accueil + compteur de blocage
    await this.sendMainMenu(phone, lang);
    const unknownCount = await sessionManager.incrementUnknownCount(phone);
    if (unknownCount >= MAX_UNKNOWN_BEFORE_ESCALATION) {
      await messageSender.sendText(phone, t(lang, 'router.stuck'));
      await this.agent.escalateToHuman(phone, EscalationReason.BOT_STUCK);
    }
  }

  /**
   * Ce numéro est-il un livreur enregistré ? (MODULE 1.3)
   * Délègue au service, qui met en cache Redis 5 min (clé `{prefix}livreur:{phone}`).
   */
  async isLivreur(phone: string): Promise<boolean> {
    return isRegisteredLivreur(phone);
  }

  /** Menu principal — texte simple numéroté (lisible en 2G, sans boutons lourds). */
  private async sendMainMenu(phone: string, lang: Lang): Promise<void> {
    await messageSender.sendText(phone, t(lang, 'router.mainMenu'));
  }

  /** Message boutique fermée (horaires Phase 6) — informatif, urgence possible. */
  private async sendClosedMessage(
    phone: string,
    merchantConfig: Awaited<ReturnType<typeof configService.getConfig>>,
    lang: Lang,
  ): Promise<void> {
    const { openHour, closeHour, closedMessage } = merchantConfig;
    const hours =
      openHour !== undefined && closeHour !== undefined
        ? t(lang, 'router.closed.hours', {
            open: String(openHour).padStart(2, '0'),
            close: String(closeHour).padStart(2, '0'),
          })
        : '';
    // Message personnalisé du commerçant : envoyé tel quel (il choisit sa langue).
    const message =
      closedMessage?.trim() ||
      [
        t(lang, 'router.closed.title'),
        hours,
        t(lang, 'router.closed.later'),
        t(lang, 'router.closed.urgent'),
      ]
        .filter(Boolean)
        .join('\n');
    await messageSender.sendText(phone, message);
  }

  /**
   * Détection d'intention à l'état IDLE.
   * Mots-clés français courants + variantes sans accents (SMS / fautes
   * fréquentes). Mots-clés en mooré / dioula : à fournir par un locuteur
   * natif (Phase 6, docs/TODO.md) — le menu « langue » se choisit par chiffre.
   */
  private detectIntent(normalized: string): Intent {
    const words = normalized.split(/\s+/);
    const hasWord = (keywords: readonly string[]): boolean => keywords.some((kw) => words.includes(kw));
    const contains = (keywords: readonly string[]): boolean => keywords.some((kw) => normalized.includes(kw));

    if (contains(KEYWORDS_INTENT_CATALOG)) return 'CATALOG';
    if (hasWord(KEYWORDS_INTENT_ORDER)) return 'ORDER';
    if (contains(KEYWORDS_INTENT_PAYMENT)) return 'PAYMENT';
    return 'UNKNOWN';
  }
}

// Instance partagée — un seul router pour toute l'application
export const conversationRouter = new ConversationRouter();
