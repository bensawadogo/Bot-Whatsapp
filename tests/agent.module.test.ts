/**
 * Tests — AgentModule (escalade vers un agent humain via Chatwoot).
 *
 * Tout est mocké (axios, Redis/session, historique, sender, config) :
 * aucun appel réseau. On vérifie surtout que le client n'est JAMAIS laissé
 * sans réponse ni coincé dans AGENT_ESCALATION quand Chatwoot est absent ou en
 * panne, et que les numéros ne fuient pas dans les logs.
 */
import axios from 'axios';

import { config } from '../src/config/env';
import { logger } from '../src/config/logger';
import { AgentModule } from '../src/modules/agents/agent.module';
import { EscalationReason } from '../src/modules/agents/agent.types';
import { configService } from '../src/shared/config.service';
import { history } from '../src/shared/history';
import { messageSender } from '../src/shared/sender';
import { ConversationStateEnum, sessionManager } from '../src/shared/session';

const mockHttp = { get: jest.fn(), post: jest.fn() };

jest.mock('axios', () => ({
  __esModule: true,
  default: { create: jest.fn(() => mockHttp), post: jest.fn() },
}));

jest.mock('../src/config/env', () => ({
  config: {
    chatwoot: { url: undefined, apiKey: undefined, inboxId: undefined, accountId: undefined },
    n8n: { url: undefined, apiKey: undefined },
  },
}));

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

jest.mock('../src/shared/history', () => ({ history: { get: jest.fn() } }));

jest.mock('../src/shared/session', () => ({
  ConversationStateEnum: { IDLE: 'IDLE', AGENT_ESCALATION: 'AGENT_ESCALATION' },
  sessionManager: { getSession: jest.fn(), setState: jest.fn(), updateSession: jest.fn() },
}));

jest.mock('../src/shared/config.service', () => ({
  configService: { getNotifyPhone: jest.fn(), getConfig: jest.fn() },
}));

jest.mock('../src/shared/sender', () => ({ messageSender: { sendText: jest.fn() } }));

const PHONE = '221771234567';
const MERCHANT = '221700000000';

const session = sessionManager as jest.Mocked<typeof sessionManager>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const cfgService = configService as jest.Mocked<typeof configService>;
const hist = history as jest.Mocked<typeof history>;
const mockedAxios = axios as jest.Mocked<typeof axios>;

/** Config Chatwoot mutable (le module la lit à chaque appel). */
const cw = config.chatwoot as {
  url?: string | undefined;
  apiKey?: string | undefined;
  inboxId?: number | undefined;
  accountId?: number | undefined;
};
const n8n = config.n8n as { url?: string | undefined; apiKey?: string | undefined };

function configureChatwoot(on: boolean): void {
  cw.url = on ? 'https://chat.afribot.test' : undefined;
  cw.apiKey = on ? 'cw-key' : undefined;
  cw.inboxId = on ? 3 : undefined;
  cw.accountId = on ? 1 : undefined;
}

/** Chatwoot répond normalement : contact trouvé (id 11), conversation 77. */
function chatwootHappyPath(contactFound = true): void {
  mockHttp.get.mockResolvedValue({ data: { payload: contactFound ? [{ id: 11 }] : [] } });
  mockHttp.post.mockImplementation(async (url: string) => {
    if (url.endsWith('/contacts')) return { data: { payload: { contact: { id: 12 } } } };
    if (url.endsWith('/conversations')) return { data: { id: 77 } };
    return { data: {} };
  });
}

/** Messages postés dans une conversation Chatwoot (hors création contact/conversation). */
function postedMessages(): { url: string; content: string; type: string }[] {
  return mockHttp.post.mock.calls
    .filter(([url]) => String(url).includes('/messages'))
    .map(([url, body]) => ({
      url: String(url),
      content: (body as { content: string }).content,
      type: (body as { message_type: string }).message_type,
    }));
}

let agent: AgentModule;

beforeEach(() => {
  jest.clearAllMocks();
  configureChatwoot(true);
  n8n.url = undefined;
  n8n.apiKey = undefined;
  session.getSession.mockResolvedValue({ phone: PHONE } as never);
  session.setState.mockResolvedValue(undefined as never);
  session.updateSession.mockResolvedValue(undefined as never);
  sender.sendText.mockResolvedValue(undefined);
  cfgService.getNotifyPhone.mockResolvedValue(MERCHANT);
  cfgService.getConfig.mockResolvedValue({} as never);
  hist.get.mockResolvedValue([]);
  chatwootHappyPath();
  agent = new AgentModule();
});

describe('escalateToHuman — Chatwoot non configuré (repli sans agent)', () => {
  beforeEach(() => configureChatwoot(false));

  it('informe le client, alerte le commerçant et repasse en IDLE (jamais bloqué)', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);

    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
    expect(session.setState).not.toHaveBeenCalledWith(PHONE, ConversationStateEnum.AGENT_ESCALATION);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Aucun conseiller'));
    expect(sender.sendText).toHaveBeenCalledWith(MERCHANT, expect.stringContaining(PHONE));
    expect(sender.sendText).toHaveBeenCalledWith(MERCHANT, expect.stringContaining(EscalationReason.USER_REQUEST));
    expect(mockHttp.post).not.toHaveBeenCalled();
    expect(mockHttp.get).not.toHaveBeenCalled();
  });

  it('une config Chatwoot PARTIELLE (clé manquante) compte comme non configurée', async () => {
    configureChatwoot(true);
    cw.apiKey = undefined;
    await agent.escalateToHuman(PHONE, EscalationReason.COMPLAINT);
    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
    expect(mockHttp.post).not.toHaveBeenCalled();
  });

  it('mentionne les horaires d\'ouverture quand ils sont configurés', async () => {
    cfgService.getConfig.mockResolvedValue({ openHour: 9, closeHour: 18 } as never);
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('09h — 18h'));
  });

  it('pas de numéro de notification → pas d\'alerte commerçant, le client est quand même informé', async () => {
    cfgService.getNotifyPhone.mockResolvedValue(null as never);
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.any(String));
  });

  it('config illisible (base indisponible) → horaires omis, aucune exception', async () => {
    cfgService.getConfig.mockRejectedValue(new Error('db down'));
    await expect(agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST)).resolves.toBeUndefined();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.not.stringContaining('horaires'));
  });

  it('alerte commerçant impossible → le client est informé et rien ne remonte', async () => {
    sender.sendText.mockImplementation(async (to: string) => {
      if (to === MERCHANT) throw new Error('Meta 131047');
    });
    await expect(agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST)).resolves.toBeUndefined();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Aucun conseiller'));
    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
  });

  it('message client impossible à envoyer → aucune exception', async () => {
    sender.sendText.mockRejectedValue(new Error('fenêtre 24h fermée'));
    await expect(agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST)).resolves.toBeUndefined();
  });

  it('ne journalise pas le numéro complet du client', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    const logged = JSON.stringify([(logger.warn as jest.Mock).mock.calls, (logger.error as jest.Mock).mock.calls]);
    expect(logged).not.toContain(PHONE);
  });
});

describe('escalateToHuman — nouvelle escalade Chatwoot', () => {
  it('ouvre une conversation, enregistre les identifiants en session et rassure le client', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.PAYMENT_ISSUE);

    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.AGENT_ESCALATION);
    expect(session.updateSession).toHaveBeenCalledWith(PHONE, {
      chatwootContactId: 11,
      chatwootConversationId: 77,
    });
    const opening = postedMessages()[0];
    expect(opening.url).toBe('/api/v1/accounts/1/conversations/77/messages');
    expect(opening.type).toBe('outgoing');
    expect(opening.content).toContain(EscalationReason.PAYMENT_ISSUE);
    expect(opening.content).toContain(PHONE);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Un conseiller a été prévenu'));
  });

  it('réutilise le contact existant (pas de doublon)', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    const created = mockHttp.post.mock.calls.filter(([url]) => String(url).endsWith('/contacts'));
    expect(created).toHaveLength(0);
  });

  it('crée le contact s\'il n\'existe pas', async () => {
    chatwootHappyPath(false);
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    const created = mockHttp.post.mock.calls.filter(([url]) => String(url).endsWith('/contacts'));
    expect(created).toHaveLength(1);
    expect(created[0][1]).toEqual(expect.objectContaining({ phone_number: PHONE, inbox_id: 3 }));
    expect(session.updateSession).toHaveBeenCalledWith(PHONE, expect.objectContaining({ chatwootContactId: 12 }));
  });

  it('transfère l\'historique en ordre chronologique (Redis : plus récent en premier) et tronque à 1000 caractères', async () => {
    hist.get.mockResolvedValue([
      { fromMe: true, text: 'Dernier message du bot', type: 'text', at: 3 },
      { fromMe: false, text: 'x'.repeat(1500), type: 'text', at: 2 },
      { fromMe: false, text: 'Bonjour', type: 'text', at: 1 },
    ]);

    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);

    const contents = postedMessages().map(m => m.content);
    // [0] ouverture, puis historique du plus ancien au plus récent
    expect(contents[1]).toBe('Client 👤 : Bonjour');
    expect(contents[2]).toBe(`Client 👤 : ${'x'.repeat(1000)}`);
    expect(contents[3]).toBe('Bot 🤖 : Dernier message du bot');
  });

  it('historique vide → message explicite pour l\'agent', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
    expect(postedMessages().map(m => m.content)).toContain('(Aucun historique disponible)');
  });

  it('alerte l\'agent via n8n quand il est configuré', async () => {
    n8n.url = 'https://n8n.afribot.test';
    n8n.apiKey = 'n8n-key';
    mockedAxios.post.mockResolvedValue({ data: {} });

    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);

    expect(mockedAxios.post).toHaveBeenCalledWith(
      'https://n8n.afribot.test/webhook/afribot-escalade',
      expect.objectContaining({ conversationId: 77, source: 'afribot' }),
      expect.objectContaining({ headers: { 'X-N8N-API-KEY': 'n8n-key' } }),
    );
    // Le numéro du client n'est PAS envoyé à n8n (seulement l'id de conversation)
    expect(JSON.stringify(mockedAxios.post.mock.calls)).not.toContain(PHONE);
  });

  it('n8n en panne → l\'escalade réussit quand même (simple avertissement)', async () => {
    n8n.url = 'https://n8n.afribot.test';
    n8n.apiKey = 'n8n-key';
    mockedAxios.post.mockRejectedValue(new Error('ECONNREFUSED'));

    await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Un conseiller a été prévenu'));
    expect(session.setState).not.toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
  });

  describe('Chatwoot en panne', () => {
    let timeoutSpy: jest.SpyInstance;

    beforeEach(() => {
      // Supprime le backoff 500 ms / 1 s des 3 tentatives.
      timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
        fn();
        return 0 as unknown as NodeJS.Timeout;
      }) as unknown as typeof setTimeout);
    });

    afterEach(() => timeoutSpy.mockRestore());

    it('3 tentatives puis repli : client informé, retour IDLE, pas de faux « conseiller prévenu »', async () => {
      mockHttp.get.mockRejectedValue(new Error('503'));

      await expect(agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST)).resolves.toBeUndefined();

      expect(mockHttp.get).toHaveBeenCalledTimes(3);
      expect(session.setState).toHaveBeenLastCalledWith(PHONE, ConversationStateEnum.IDLE);
      expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Aucun conseiller'));
      expect(sender.sendText).not.toHaveBeenCalledWith(PHONE, expect.stringContaining('Un conseiller a été prévenu'));
      expect(sender.sendText).toHaveBeenCalledWith(MERCHANT, expect.stringContaining(PHONE));
    });

    it('une erreur transitoire (1 échec sur 3) est absorbée par le retry', async () => {
      mockHttp.get.mockRejectedValueOnce(new Error('timeout')).mockResolvedValue({ data: { payload: [{ id: 11 }] } });

      await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);

      expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Un conseiller a été prévenu'));
    });

    it('les logs d\'échec ne contiennent pas le numéro complet', async () => {
      mockHttp.get.mockRejectedValue(new Error('503'));
      await agent.escalateToHuman(PHONE, EscalationReason.USER_REQUEST);
      const logged = JSON.stringify([(logger.warn as jest.Mock).mock.calls, (logger.error as jest.Mock).mock.calls]);
      expect(logged).not.toContain(PHONE);
    });
  });
});

describe('escalateToHuman — conversation déjà ouverte', () => {
  beforeEach(() => {
    session.getSession.mockResolvedValue({ phone: PHONE, chatwootConversationId: 55 } as never);
  });

  it('relance l\'agent sans rouvrir de conversation ni renvoyer l\'historique', async () => {
    await agent.escalateToHuman(PHONE, EscalationReason.COMPLAINT);

    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.AGENT_ESCALATION);
    expect(mockHttp.get).not.toHaveBeenCalled();
    const urls = mockHttp.post.mock.calls.map(([url]) => String(url));
    expect(urls).toEqual(['/api/v1/accounts/1/conversations/55/messages']);
    expect(postedMessages()[0].content).toContain(EscalationReason.COMPLAINT);
    expect(hist.get).not.toHaveBeenCalled();
    expect(session.updateSession).not.toHaveBeenCalled();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('déjà été prévenu'));
  });

  it('échec de la relance → le client reçoit quand même une réponse', async () => {
    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    try {
      mockHttp.post.mockRejectedValue(new Error('500'));
      await expect(agent.escalateToHuman(PHONE, EscalationReason.COMPLAINT)).resolves.toBeUndefined();
      expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('déjà été prévenu'));
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});

describe('handle — relais des messages client pendant l\'escalade', () => {
  it('relaie le message vers Chatwoot (incoming), sans réponse automatique au client', async () => {
    session.getSession.mockResolvedValue({ phone: PHONE, chatwootConversationId: 55 } as never);

    await agent.handle(PHONE, 'Où est ma commande ?');

    expect(postedMessages()).toEqual([
      { url: '/api/v1/accounts/1/conversations/55/messages', content: 'Où est ma commande ?', type: 'incoming' },
    ]);
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('tronque un message client à 2000 caractères', async () => {
    session.getSession.mockResolvedValue({ phone: PHONE, chatwootConversationId: 55 } as never);
    await agent.handle(PHONE, 'y'.repeat(5000));
    expect(postedMessages()[0].content).toHaveLength(2000);
  });

  it('échec du relais → journalisé (numéro masqué), aucune exception', async () => {
    const timeoutSpy = jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void) => {
      fn();
      return 0 as unknown as NodeJS.Timeout;
    }) as unknown as typeof setTimeout);
    try {
      session.getSession.mockResolvedValue({ phone: PHONE, chatwootConversationId: 55 } as never);
      mockHttp.post.mockRejectedValue(new Error('502'));

      await expect(agent.handle(PHONE, 'Bonjour')).resolves.toBeUndefined();

      expect(logger.error).toHaveBeenCalled();
      expect(JSON.stringify((logger.error as jest.Mock).mock.calls)).not.toContain(PHONE);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it('pas de conversation en session → ré-escalade (BOT_STUCK), jamais de message perdu', async () => {
    configureChatwoot(false);
    session.getSession.mockResolvedValue({ phone: PHONE } as never);

    await agent.handle(PHONE, 'Allô ?');

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Aucun conseiller'));
    expect(sender.sendText).toHaveBeenCalledWith(MERCHANT, expect.stringContaining(EscalationReason.BOT_STUCK));
    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
  });
});

describe('resolveEscalation', () => {
  it('efface les liens Chatwoot et remet le client sous le contrôle du bot (IDLE)', async () => {
    await agent.resolveEscalation(PHONE);

    expect(session.updateSession).toHaveBeenCalledWith(PHONE, {
      chatwootConversationId: undefined,
      chatwootContactId: undefined,
    });
    expect(session.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
  });
});
