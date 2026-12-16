/**
 * Tests — ConversationRouter : choix de la langue (Phase 6, étape 1).
 *
 * Couvre : mot-clé global « langue » / « language » (tous états) → menu
 * numéroté ; état CHOOSING_LANGUAGE : 1 / 2 / 3 → langue enregistrée +
 * menu d'accueil dans la nouvelle langue ; réponse invalide → menu ré-affiché ;
 * la langue résolue est utilisée pour les messages du router.
 *
 * Mêmes mocks que conversation.router.test.ts, plus :
 *  - language.service mocké (resolveLanguage / setLanguage) ;
 *  - catalogue mooré mocké avec des MARQUEURS DE TEST (pas du mooré) pour
 *    vérifier qu'une traduction remplie est bien utilisée.
 */
import { ConversationRouter } from '../src/shared/conversation.router';
import { sessionManager, ConversationStateEnum, type ConversationState } from '../src/shared/session';
import { messageSender } from '../src/shared/sender';
import { configService } from '../src/shared/config.service';
import { isShopOpen } from '../src/shared/businessHours';
import { deliveryModule } from '../src/modules/delivery/delivery.module';
import { isRegisteredLivreur } from '../src/modules/delivery/delivery.service';
import { resolveLanguage, setLanguage } from '../src/shared/i18n/language.service';
import { fr } from '../src/shared/i18n/fr';

jest.mock('../src/config/env', () => ({
  config: {
    server: {
      nodeEnv: 'test',
      isProduction: false,
      port: 3001,
      appUrl: 'https://afribot.test',
      logLevel: 'error',
      jwtSecret: 'test-secret-32-caracteres-minimum-ok-1234',
      jwtExpiresIn: '1h',
      dashboardAdminEmail: 'admin@afribot.test',
      dashboardAdminPassword: 'motdepassefort123',
    },
    database: { url: 'postgresql://afribot:test@localhost:5432/afribot_test' },
    redis: {
      url: 'redis://:test-password@localhost:6379/0',
      password: 'test-password',
      prefix: 'afribot:',
      sessionTtl: 1800,
    },
    evolution: {
      apiUrl: 'http://localhost:8080',
      apiKey: 'test-evolution-key',
      instanceName: 'afribot-test',
      integration: 'WHATSAPP-BUSINESS',
      waBusinessTokenWebhook: 'test-webhook-token',
      waBusinessUrl: 'https://graph.facebook.com',
      waBusinessVersion: 'v20.0',
    },
    payment: {
      cinetpay: {
        siteId: 'test-site-id',
        apiKey: 'test-api-key',
        notifyUrl: 'http://localhost:3000/webhook/payment',
        currency: 'XOF',
        baseUrl: 'https://api-checkout.cinetpay.com/v2',
      },
      fedapay: { secretKey: undefined, publicKey: undefined, environment: 'sandbox' },
      direct: { waveNumber: undefined, orangeNumber: undefined, moovNumber: undefined },
      pawapay: { apiToken: undefined, environment: 'sandbox', baseUrl: '' },
    },
    chatwoot: { url: undefined, apiKey: undefined, inboxId: undefined, accountId: undefined },
    merchant: { id: 'admin', name: 'Test', phone: undefined, timezone: 'Africa/Dakar', openHour: 9, closeHour: 18 },
    n8n: { url: undefined, apiKey: undefined, encryptionKey: undefined },
    speech: { digiDays: { token: undefined }, smigo: { endpoint: undefined, token: undefined } },
  },
}));
jest.mock('../src/config/database', () => ({ prisma: {} }));
jest.mock('../src/shared/session', () => ({
  ConversationStateEnum: {
    IDLE: 'IDLE',
    BROWSING_CATALOG: 'BROWSING_CATALOG',
    ORDERING: 'ORDERING',
    AWAITING_PAYMENT: 'AWAITING_PAYMENT',
    COMPLETED: 'COMPLETED',
    AGENT_ESCALATION: 'AGENT_ESCALATION',
    CHOOSING_LANGUAGE: 'CHOOSING_LANGUAGE',
    ONBOARDING_NAME: 'ONBOARDING_NAME',
    ONBOARDING_HOURS_OPEN: 'ONBOARDING_HOURS_OPEN',
    ONBOARDING_HOURS_CLOSE: 'ONBOARDING_HOURS_CLOSE',
    ONBOARDING_PAYMENT: 'ONBOARDING_PAYMENT',
    ONBOARDING_WAVE: 'ONBOARDING_WAVE',
    ONBOARDING_LIVREUR: 'ONBOARDING_LIVREUR',
    ONBOARDING_LIVREUR_PHONE: 'ONBOARDING_LIVREUR_PHONE',
  },
  sessionManager: {
    getSession: jest.fn(),
    setState: jest.fn(),
    updateSession: jest.fn(),
    resetUnknownCount: jest.fn(),
    incrementUnknownCount: jest.fn(),
    deleteSession: jest.fn(),
  },
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: {
    sendText: jest.fn(),
    sendList: jest.fn(),
    sendImage: jest.fn(),
    sendButtons: jest.fn(),
    sendTextTemplate: jest.fn(),
  },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: { getNotifyPhone: jest.fn(), getConfig: jest.fn() },
}));
jest.mock('../src/shared/businessHours', () => ({
  isShopOpen: jest.fn().mockReturnValue(true),
}));
jest.mock('../src/modules/delivery/delivery.module', () => ({
  deliveryModule: {
    handleLivreurResponse: jest.fn(),
    handleCustomerDeliveryFeedback: jest.fn(),
  },
}));
jest.mock('../src/modules/delivery/delivery.service', () => ({
  isRegisteredLivreur: jest.fn(),
}));
jest.mock('../src/shared/meta.compliance', () => ({
  handleOptOutKeyword: jest.fn().mockResolvedValue(false),
}));
jest.mock('../src/modules/onboarding/guided.onboarding', () => ({
  handle: jest.fn(),
  isOnboardingState: jest.fn().mockReturnValue(false),
}));

jest.mock('../src/shared/i18n/language.service', () => ({
  resolveLanguage: jest.fn(),
  setLanguage: jest.fn(),
}));
jest.mock('../src/shared/i18n/mos', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fr: frCatalog } = require('../src/shared/i18n/fr') as { fr: Record<string, string> };
  const empty = Object.fromEntries(Object.keys(frCatalog).map((k) => [k, '']));
  return {
    mos: { ...empty, 'router.mainMenu': '[test-mos] menu', 'language.changed': '[test-mos] {language}' },
  };
});

const PHONE = '22670123456';

const sm = sessionManager as jest.Mocked<typeof sessionManager>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const configSvc = configService as jest.Mocked<typeof configService>;
const shopOpen = isShopOpen as jest.MockedFn<typeof isShopOpen>;
const dlv = deliveryModule as jest.Mocked<typeof deliveryModule>;
const isLivreurSvc = isRegisteredLivreur as jest.MockedFn<typeof isRegisteredLivreur>;
const resolveLang = resolveLanguage as jest.MockedFn<typeof resolveLanguage>;
const setLang = setLanguage as jest.MockedFn<typeof setLanguage>;

const catalog = { handle: jest.fn().mockResolvedValue(undefined) };
const order = { handle: jest.fn().mockResolvedValue(undefined) };
const payment = {
  handle: jest.fn().mockResolvedValue(undefined),
  handleMerchantValidation: jest.fn().mockResolvedValue(true),
};
const agent = {
  handle: jest.fn().mockResolvedValue(undefined),
  escalateToHuman: jest.fn().mockResolvedValue(undefined),
};

function makeSession(overrides: Partial<ConversationState> = {}): ConversationState {
  return { phoneNumber: PHONE, state: ConversationStateEnum.IDLE, lastActivity: Date.now(), ...overrides };
}

const sentTexts = (): string[] => sender.sendText.mock.calls.map((c) => c[1]);

describe('ConversationRouter — choix de la langue', () => {
  let router: ConversationRouter;

  beforeEach(() => {
    jest.clearAllMocks();
    router = new ConversationRouter(catalog as never, order as never, payment as never, agent as never);
    sm.getSession.mockResolvedValue(makeSession());
    sm.setState.mockResolvedValue();
    sm.updateSession.mockResolvedValue();
    sm.resetUnknownCount.mockResolvedValue();
    sm.incrementUnknownCount.mockResolvedValue(1);
    configSvc.getNotifyPhone.mockResolvedValue(null);
    configSvc.getConfig.mockResolvedValue({ openHour: 9, closeHour: 18, closedMessage: null } as never);
    shopOpen.mockReturnValue(true);
    dlv.handleCustomerDeliveryFeedback.mockResolvedValue(false);
    isLivreurSvc.mockResolvedValue(false);
    resolveLang.mockResolvedValue('fr');
    setLang.mockResolvedValue();
  });

  describe('mot-clé global « langue »', () => {
    it.each(['langue', 'LANGUE', 'Langue !', 'language', 'langues'])('« %s » ouvre le menu des langues', async (text) => {
      await router.route(PHONE, text, 'text');

      expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.CHOOSING_LANGUAGE);
      expect(sm.resetUnknownCount).toHaveBeenCalledWith(PHONE);
      expect(sender.sendText).toHaveBeenCalledTimes(1);
      const menu = sentTexts()[0];
      expect(menu).toContain(fr['language.menu']);
      expect(menu).toContain('1. Français');
      expect(menu).toContain('2. Mooré');
      expect(menu).toContain('3. Dioula');
      expect(catalog.handle).not.toHaveBeenCalled();
    });

    it('fonctionne aussi en pleine commande (prioritaire sur le flow)', async () => {
      sm.getSession.mockResolvedValue(makeSession({ state: ConversationStateEnum.ORDERING }));
      await router.route(PHONE, 'langue', 'text');

      expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.CHOOSING_LANGUAGE);
      expect(order.handle).not.toHaveBeenCalled();
    });

    it('résout la langue du client avec la session déjà lue', async () => {
      const session = makeSession({ language: 'dyu' });
      sm.getSession.mockResolvedValue(session);
      await router.route(PHONE, 'langue', 'text');
      expect(resolveLang).toHaveBeenCalledWith(PHONE, session);
    });
  });

  describe('état CHOOSING_LANGUAGE', () => {
    beforeEach(() => {
      sm.getSession.mockResolvedValue(makeSession({ state: ConversationStateEnum.CHOOSING_LANGUAGE }));
    });

    it.each([
      ['1', 'fr', 'Français'],
      ['2', 'mos', 'Mooré'],
      ['3', 'dyu', 'Dioula'],
    ] as const)('« %s » enregistre %s, revient à l’accueil et confirme', async (digit, lang, name) => {
      await router.route(PHONE, digit, 'text');

      expect(setLang).toHaveBeenCalledWith(PHONE, lang);
      expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
      expect(sm.resetUnknownCount).toHaveBeenCalledWith(PHONE);
      expect(sender.sendText).toHaveBeenCalledTimes(2);
      const [confirmation, mainMenu] = sentTexts();
      expect(confirmation).toContain(name);
      expect(mainMenu).toBeDefined();
      // Ordre : enregistrement AVANT les messages
      expect(setLang.mock.invocationCallOrder[0]).toBeLessThan(sender.sendText.mock.invocationCallOrder[0] ?? 0);
    });

    it('« 3 » (dioula, non traduit) : confirmation et menu en français (repli)', async () => {
      await router.route(PHONE, '3', 'text');
      expect(sentTexts()).toEqual(['✅ Langue enregistrée : Dioula.', fr['router.mainMenu']]);
    });

    it('« 2 » (mooré) : messages tirés du catalogue mooré quand il est rempli', async () => {
      await router.route(PHONE, '2', 'text');
      expect(sentTexts()).toEqual(['[test-mos] Mooré', '[test-mos] menu']);
    });

    it.each(['4', '0', '12', 'riz', 'moore'])('réponse invalide « %s » : menu ré-affiché, rien enregistré', async (text) => {
      await router.route(PHONE, text, 'text');

      expect(setLang).not.toHaveBeenCalled();
      expect(sm.setState).not.toHaveBeenCalled();
      expect(sender.sendText).toHaveBeenCalledTimes(1);
      const reply = sentTexts()[0];
      expect(reply).toContain(fr['language.invalid']);
      expect(reply).toContain('2. Mooré');
    });

    it('« menu » quitte le choix sans rien enregistrer', async () => {
      await router.route(PHONE, 'menu', 'text');

      expect(setLang).not.toHaveBeenCalled();
      expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
      expect(sentTexts()).toEqual([fr['router.mainMenu']]);
    });

    it('le choix reste possible boutique fermée (pas bloqué par les horaires)', async () => {
      shopOpen.mockReturnValue(false);
      await router.route(PHONE, '1', 'text');
      expect(setLang).toHaveBeenCalledWith(PHONE, 'fr');
    });
  });

  describe('langue résolue utilisée par le router', () => {
    it('menu d’accueil dans la langue du client (mooré rempli)', async () => {
      resolveLang.mockResolvedValue('mos');
      await router.route(PHONE, 'menu', 'text');
      expect(sentTexts()).toEqual(['[test-mos] menu']);
    });

    it('menu d’accueil en dioula vide → repli français, qui mentionne « langue »', async () => {
      resolveLang.mockResolvedValue('dyu');
      await router.route(PHONE, 'menu', 'text');
      expect(sentTexts()).toEqual([fr['router.mainMenu']]);
      expect(sentTexts()[0]).toContain('« langue »');
    });

    it('message boutique fermée : textes du catalogue (horaires interpolés)', async () => {
      shopOpen.mockReturnValue(false);
      await router.route(PHONE, 'bonsoir tout le monde', 'text');
      const closed = sentTexts()[0];
      expect(closed).toContain(fr['router.closed.title']);
      expect(closed).toContain('Nos horaires : 09h — 18h.');
      expect(closed).toContain(fr['router.closed.urgent']);
    });
  });
});
