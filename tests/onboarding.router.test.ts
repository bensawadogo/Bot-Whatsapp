/**
 * Tests d'intégration — ConversationRouter + onboarding guidé RÉEL.
 *
 * Contrairement à tests/conversation.router.test.ts (onboarding mocké), ici le
 * vrai module guided.onboarding est branché derrière le vrai routeur, avec une
 * session Redis simulée en mémoire. On vérifie le scénario d'attaque central :
 * un CLIENT qui tape « ACTIVER » ne doit jamais pouvoir écrire la configuration
 * (numéros Wave/Orange = détournement des paiements).
 */
import { ConversationRouter } from '../src/shared/conversation.router';
import { ConversationStateEnum, sessionManager, type ConversationState } from '../src/shared/session';
import { messageSender } from '../src/shared/sender';
import { configService } from '../src/shared/config.service';
import { isRegisteredLivreur } from '../src/modules/delivery/delivery.service';
import { deliveryModule } from '../src/modules/delivery/delivery.module';

const MERCHANT = '221770000001';
const CLIENT = '221779999999';
const CLIENT_2 = '221778888888';

jest.mock('../src/config/env', () => {
  const actual = jest.requireActual<typeof import('../src/config/env')>('../src/config/env');
  return {
    config: {
      ...actual.config,
      merchant: { ...actual.config.merchant, id: 'admin', phone: '+221770000001', timezone: 'Africa/Dakar' },
    },
  };
});
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({ prisma: {} }));
jest.mock('../src/shared/tenant', () => ({
  SINGLE_TENANT_MERCHANT_ID: 'admin',
  ensureMerchant: jest.fn().mockResolvedValue('admin'),
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: jest.fn().mockResolvedValue(undefined) },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: { isConfigured: jest.fn(), updateConfig: jest.fn(), getNotifyPhone: jest.fn(), getConfig: jest.fn() },
}));
jest.mock('../src/shared/businessHours', () => ({ isShopOpen: jest.fn().mockReturnValue(true) }));
jest.mock('../src/shared/meta.compliance', () => ({ handleOptOutKeyword: jest.fn().mockResolvedValue(false) }));
jest.mock('../src/modules/delivery/delivery.module', () => ({
  deliveryModule: { handleLivreurResponse: jest.fn(), handleCustomerDeliveryFeedback: jest.fn() },
}));
jest.mock('../src/modules/delivery/delivery.service', () => ({
  isRegisteredLivreur: jest.fn(),
  createLivreur: jest.fn(async (dto: { phone: string; name: string }) => ({ phone: dto.phone, name: dto.name })),
}));
jest.mock('../src/shared/session', () => {
  const store = new Map<string, Record<string, unknown>>();
  const key = (phone: string): string => phone.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
  const read = (phone: string): Record<string, unknown> =>
    store.get(key(phone)) ?? { phoneNumber: phone, state: 'IDLE', lastActivity: 0 };
  const write = (phone: string, data: Record<string, unknown>): void => {
    store.set(key(phone), JSON.parse(JSON.stringify({ ...data, phoneNumber: phone })) as Record<string, unknown>);
  };
  return {
    ConversationStateEnum: {
      IDLE: 'IDLE',
      BROWSING_CATALOG: 'BROWSING_CATALOG',
      ORDERING: 'ORDERING',
      AWAITING_PAYMENT: 'AWAITING_PAYMENT',
      COMPLETED: 'COMPLETED',
      AGENT_ESCALATION: 'AGENT_ESCALATION',
      ONBOARDING_NAME: 'ONBOARDING_NAME',
      ONBOARDING_HOURS_OPEN: 'ONBOARDING_HOURS_OPEN',
      ONBOARDING_HOURS_CLOSE: 'ONBOARDING_HOURS_CLOSE',
      ONBOARDING_PAYMENT: 'ONBOARDING_PAYMENT',
      ONBOARDING_WAVE: 'ONBOARDING_WAVE',
      ONBOARDING_LIVREUR: 'ONBOARDING_LIVREUR',
      ONBOARDING_LIVREUR_PHONE: 'ONBOARDING_LIVREUR_PHONE',
    },
    sessionManager: {
      __store: store,
      getSession: jest.fn(async (phone: string) => read(phone)),
      updateSession: jest.fn(async (phone: string, data: Record<string, unknown>) => {
        write(phone, { ...read(phone), ...data });
      }),
      setState: jest.fn(async (phone: string, state: string) => {
        write(phone, { ...read(phone), state });
      }),
      resetUnknownCount: jest.fn(async () => undefined),
      incrementUnknownCount: jest.fn(async () => 1),
      deleteSession: jest.fn(async () => undefined),
    },
  };
});

const S = ConversationStateEnum;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const cfgSvc = configService as jest.Mocked<typeof configService>;
const isLivreurSvc = isRegisteredLivreur as jest.MockedFn<typeof isRegisteredLivreur>;
const dlv = deliveryModule as jest.Mocked<typeof deliveryModule>;
const sessions = (sessionManager as unknown as { __store: Map<string, Record<string, unknown>> }).__store;

const catalog = { handle: jest.fn().mockResolvedValue(undefined) };
const order = { handle: jest.fn().mockResolvedValue(undefined) };
const payment = { handle: jest.fn().mockResolvedValue(undefined), handleMerchantValidation: jest.fn() };
const agent = { handle: jest.fn().mockResolvedValue(undefined), escalateToHuman: jest.fn().mockResolvedValue(undefined) };

function session(phone: string): ConversationState {
  return (sessions.get(phone.replace(/\D/g, '')) ?? { state: S.IDLE }) as unknown as ConversationState;
}
function textsSentTo(phone: string): string[] {
  return sender.sendText.mock.calls.filter((c) => c[0] === phone).map((c) => String(c[1]));
}

let router: ConversationRouter;

beforeEach(() => {
  sessions.clear();
  router = new ConversationRouter(catalog as never, order as never, payment as never, agent as never);
  cfgSvc.isConfigured.mockResolvedValue(false);
  cfgSvc.updateConfig.mockResolvedValue({} as never);
  cfgSvc.getNotifyPhone.mockResolvedValue(null);
  cfgSvc.getConfig.mockResolvedValue({ openHour: 0, closeHour: 24, timezone: 'Africa/Dakar' } as never);
  isLivreurSvc.mockResolvedValue(false);
  dlv.handleCustomerDeliveryFeedback.mockResolvedValue(false);
});

describe('ACTIVER par un CLIENT (scénario de prise de contrôle)', () => {
  it.each(['ACTIVER', 'activer', '  Activer  ', 'ACTIVER !', 'Activer?', 'Àctiver'])(
    '« %s » → refus : pas d’état ONBOARDING, aucune écriture',
    async (text) => {
      await router.route(CLIENT, text, 'text');

      expect(session(CLIENT).state).toBe(S.IDLE);
      expect(session(CLIENT).onboarding).toBeUndefined();
      expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
      expect(textsSentTo(CLIENT).join('\n')).toContain('Seul le numéro du commerçant');
    },
  );

  it('séquence d’attaque complète via le routeur : la config n’est jamais modifiée', async () => {
    for (const msg of ['ACTIVER', 'Boutique Pirate', '1', '1', '2', '22679999999', '2']) {
      await router.route(CLIENT, msg, 'text');
    }

    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session(CLIENT).onboarding).toBeUndefined();
    expect(JSON.stringify([...sessions.values()])).not.toContain('22679999999');
  });

  it('bot déjà configuré : refus neutre « déjà configuré »', async () => {
    cfgSvc.isConfigured.mockResolvedValue(true);
    await router.route(CLIENT, 'ACTIVER', 'text');

    expect(textsSentTo(CLIENT).join('\n')).toContain('déjà configuré');
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });

  it('session ONBOARDING_* forgée pour un client : le message suivant la détruit sans rien écrire', async () => {
    sessions.set(CLIENT, {
      phoneNumber: CLIENT,
      state: S.ONBOARDING_LIVREUR,
      onboarding: { businessName: 'Pirate', paymentMode: 'DIRECT', waveNumber: '22679999999', livreurChoice: 3 },
      lastActivity: 0,
    });

    await router.route(CLIENT, '3', 'text');

    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(session(CLIENT).onboarding).toBeUndefined();
  });

  it('le client n’atteint jamais les autres handlers via ACTIVER (catalogue, commande, paiement)', async () => {
    await router.route(CLIENT, 'ACTIVER', 'text');

    expect(catalog.handle).not.toHaveBeenCalled();
    expect(order.handle).not.toHaveBeenCalled();
    expect(payment.handle).not.toHaveBeenCalled();
  });
});

describe('ACTIVER par le commerçant (numéro MERCHANT_PHONE)', () => {
  async function runFlow(phone: string): Promise<void> {
    for (const msg of ['ACTIVER', 'Boutique Fati', '2', '2', '2', '+226 70 00 00 00', '2']) {
      await router.route(phone, msg, 'text');
    }
  }

  it.each([MERCHANT, '+221770000001', '221770000001@s.whatsapp.net'])(
    'parcours complet depuis « %s » → config écrite une seule fois, session nettoyée',
    async (phone) => {
      await runFlow(phone);

      expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
      expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({
        businessName: 'Boutique Fati',
        openHour: 7,
        closeHour: 18,
        paymentMode: 'DIRECT',
        waveNumber: '22670000000',
        merchantNotifPhone: phone,
      });
      expect(cfgSvc.updateConfig.mock.calls[0][0].orangeNumber).toBeUndefined();
      expect(session(phone).state).toBe(S.IDLE);
      expect(session(phone).onboarding).toBeUndefined();
    },
  );

  it('pendant l’onboarding, les saisies ne partent pas vers le catalogue / les commandes', async () => {
    await router.route(MERCHANT, 'ACTIVER', 'text');
    await router.route(MERCHANT, 'catalogue', 'text'); // devient simplement le nom du commerce

    expect(catalog.handle).not.toHaveBeenCalled();
    expect(session(MERCHANT).state).toBe(S.ONBOARDING_HOURS_OPEN);
    expect(session(MERCHANT).onboarding?.businessName).toBe('catalogue');
  });

  it('« annuler » via le routeur sort de l’onboarding sans rien écrire', async () => {
    await router.route(MERCHANT, 'ACTIVER', 'text');
    await router.route(MERCHANT, 'Boutique', 'text');
    await router.route(MERCHANT, 'annuler', 'text');

    expect(session(MERCHANT).state).toBe(S.IDLE);
    expect(session(MERCHANT).onboarding).toBeUndefined();
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(textsSentTo(MERCHANT).join('\n')).toContain('Configuration annulée');
  });
});

describe('isolation entre numéros (messages entrelacés)', () => {
  it('un client qui tape ACTIVER pendant l’onboarding du commerçant ne perturbe pas sa session', async () => {
    await router.route(MERCHANT, 'ACTIVER', 'text');
    await router.route(MERCHANT, 'Boutique Fati', 'text');

    await router.route(CLIENT, 'ACTIVER', 'text');
    await router.route(CLIENT, 'Boutique Pirate', 'text');
    await router.route(CLIENT_2, '2', 'text');

    expect(session(MERCHANT).state).toBe(S.ONBOARDING_HOURS_OPEN);
    expect(session(MERCHANT).onboarding).toEqual({ businessName: 'Boutique Fati' });

    // Le commerçant termine normalement : seules SES valeurs sont écrites
    for (const msg of ['2', '2', '1', '3']) await router.route(MERCHANT, msg, 'text');

    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
    expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({ businessName: 'Boutique Fati' });
    expect(JSON.stringify(cfgSvc.updateConfig.mock.calls)).not.toContain('Pirate');
  });

  it('messages du commerçant envoyés en rafale : traités dans l’ordre (file par numéro)', async () => {
    await Promise.all(
      ['ACTIVER', 'Boutique Fati', '2', '2', '1', '3'].map((m) => router.route(MERCHANT, m, 'text')),
    );

    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
    expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({
      businessName: 'Boutique Fati',
      openHour: 7,
      closeHour: 18,
      paymentMode: 'COD',
    });
  });
});

describe('priorité livreur', () => {
  it('un numéro enregistré comme livreur est routé vers le module livraison, jamais vers l’onboarding', async () => {
    isLivreurSvc.mockResolvedValue(true);

    await router.route(CLIENT, 'ACTIVER', 'text');

    expect(dlv.handleLivreurResponse).toHaveBeenCalledWith(CLIENT, 'ACTIVER');
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session(CLIENT).state).toBe(S.IDLE);
  });
});
