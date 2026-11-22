/**
 * Campagnes — statuts de messages (R6) :
 *  - handleStatusWebhook : idempotent, monotone (SENT < DELIVERED < READ < REPLIED),
 *    compare-and-set atomique, compteurs incrémentés uniquement à l'avance réelle ;
 *  - capture du wamid renvoyé par Evolution (extractMessageId + variantes *Tracked).
 *
 * Prisma est remplacé par un mini-magasin en mémoire : le compare-and-set
 * (updateMany conditionné au statut) est réellement exercé.
 */
type Row = Record<string, unknown>;

const mockContacts: Row[] = [];
const mockCampaigns = new Map<string, Row>();
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

function mockMatches(c: Row, where: Row): boolean {
  return Object.entries(where).every(([k, v]) => c[k] === v);
}

function mockApply(row: Row, data: Row): void {
  for (const [k, v] of Object.entries(data)) {
    if (typeof v === 'object' && v !== null && 'increment' in v) {
      row[k] = (row[k] as number) + (v as { increment: number }).increment;
    } else {
      row[k] = v;
    }
  }
}

const mockTx = {
  campaignContact: {
    findFirst: async ({ where }: { where: Row }): Promise<Row | null> =>
      mockContacts.find((c) => mockMatches(c, where)) ?? null,
    updateMany: async ({ where, data }: { where: Row; data: Row }): Promise<{ count: number }> => {
      const hits = mockContacts.filter((c) => mockMatches(c, where));
      hits.forEach((c) => mockApply(c, data));
      return { count: hits.length };
    },
  },
  campaign: {
    update: async ({ where, data }: { where: { id: string }; data: Row }): Promise<Row> => {
      const row = mockCampaigns.get(where.id) as Row;
      mockApply(row, data);
      return row;
    },
  },
};

jest.mock('../src/config/database', () => ({
  prisma: {
    ...mockTx,
    $transaction: async (fn: (tx: typeof mockTx) => Promise<unknown>): Promise<unknown> => fn(mockTx),
  },
}));
jest.mock('../src/config/logger', () => ({ logger: mockLogger }));
jest.mock('../src/shared/sender', () => ({ messageSender: { sendText: jest.fn() } }));
jest.mock('axios', () => ({ create: jest.fn(), isAxiosError: (): boolean => false }));
jest.mock('../src/shared/history', () => ({ history: { append: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/shared/meta.compliance', () => ({
  checkMessageCompliance: jest.fn().mockReturnValue({ valid: true }),
  checkWindowCompliance: jest.fn().mockResolvedValue({ status: 'IN_WINDOW' }),
  isInternalRecipient: jest.fn().mockResolvedValue(false),
  isMarketingOptedOut: jest.fn().mockResolvedValue(false),
  logConversation: jest.fn().mockResolvedValue(undefined),
  enforceOptIn: jest.fn().mockResolvedValue(true),
}));

import axios from 'axios';

import { handleStatusWebhook } from '../src/modules/campaigns/campaign.ctwa';

function seed(status: string, over: Row = {}): void {
  mockContacts.length = 0;
  mockContacts.push({
    id: 'k1',
    campaignId: 'c1',
    phoneNumber: '221771234567',
    status,
    wamid: 'wamid.ONE',
    deliveredAt: null,
    readAt: null,
    ...over,
  });
  mockCampaigns.set('c1', { id: 'c1', totalDelivered: 0, totalRead: 0 });
}

const contact = (): Row => mockContacts[0] as Row;
const campaign = (): Row => mockCampaigns.get('c1') as Row;
const counters = (): { delivered: unknown; read: unknown } => ({
  delivered: campaign().totalDelivered,
  read: campaign().totalRead,
});

describe('handleStatusWebhook — avance monotone', () => {
  it('SENT → DELIVERED : statut, deliveredAt et totalDelivered', async () => {
    seed('SENT');
    await expect(handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' })).resolves.toBe('ADVANCED');
    expect(contact().status).toBe('DELIVERED');
    expect(contact().deliveredAt).toBeInstanceOf(Date);
    expect(counters()).toEqual({ delivered: 1, read: 0 });
  });

  it('DELIVERED → READ : seul totalRead avance (livraison déjà comptée)', async () => {
    seed('SENT');
    await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' });
    await expect(handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' })).resolves.toBe('ADVANCED');
    expect(contact().status).toBe('READ');
    expect(contact().readAt).toBeInstanceOf(Date);
    expect(counters()).toEqual({ delivered: 1, read: 1 });
  });

  it('READ sans DELIVERED préalable : compte la livraison ET la lecture, une seule fois', async () => {
    seed('SENT');
    await expect(handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' })).resolves.toBe('ADVANCED');
    expect(contact()).toMatchObject({ status: 'READ' });
    expect(contact().deliveredAt).toBeInstanceOf(Date);
    expect(counters()).toEqual({ delivered: 1, read: 1 });
  });

  it('ordre inversé : DELIVERED après READ n’écrase pas READ et ne compte rien', async () => {
    seed('SENT');
    await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' });
    await expect(handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' })).resolves.toBe('UNCHANGED');
    expect(contact().status).toBe('READ');
    expect(counters()).toEqual({ delivered: 1, read: 1 });
  });

  it('REPLIED n’est jamais rétrogradé (DELIVERED / READ tardifs)', async () => {
    seed('REPLIED');
    await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' });
    await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' });
    expect(contact().status).toBe('REPLIED');
    expect(counters()).toEqual({ delivered: 0, read: 0 });
  });
});

describe('handleStatusWebhook — idempotence', () => {
  it('DELIVERED rejoué : un seul comptage', async () => {
    seed('SENT');
    expect(await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' })).toBe('ADVANCED');
    expect(await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' })).toBe('UNCHANGED');
    expect(counters()).toEqual({ delivered: 1, read: 0 });
  });

  it('READ rejoué : un seul comptage', async () => {
    seed('SENT');
    await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' });
    expect(await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'READ' })).toBe('UNCHANGED');
    expect(counters()).toEqual({ delivered: 1, read: 1 });
  });

  it('rafale concurrente du même statut : un seul gagnant (compare-and-set)', async () => {
    seed('SENT');
    const outcomes = await Promise.all(
      Array.from({ length: 5 }, () => handleStatusWebhook({ messageId: 'wamid.ONE', status: 'DELIVERED' })),
    );
    expect(outcomes.filter((o) => o === 'ADVANCED')).toHaveLength(1);
    expect(counters()).toEqual({ delivered: 1, read: 0 });
  });

  it('SENT (SERVER_ACK) : sans effet', async () => {
    seed('SENT');
    expect(await handleStatusWebhook({ messageId: 'wamid.ONE', status: 'SENT' })).toBe('UNCHANGED');
    expect(contact().status).toBe('SENT');
    expect(counters()).toEqual({ delivered: 0, read: 0 });
  });
});

describe('handleStatusWebhook — cas limites', () => {
  beforeEach(() => jest.clearAllMocks());

  it('wamid inconnu : ignoré sans exception ni écriture', async () => {
    seed('SENT');
    await expect(handleStatusWebhook({ messageId: 'wamid.INCONNU', status: 'READ' })).resolves.toBe('UNKNOWN_MESSAGE');
    expect(contact().status).toBe('SENT');
    expect(counters()).toEqual({ delivered: 0, read: 0 });
  });

  it('identifiant vide : ignoré (jamais de recherche wamid = "")', async () => {
    seed('SENT');
    await expect(handleStatusWebhook({ messageId: '  ', status: 'READ' })).resolves.toBe('UNKNOWN_MESSAGE');
    expect(counters()).toEqual({ delivered: 0, read: 0 });
  });

  it('FAILED : seulement journalisé (numéro masqué), aucun changement ni blocage', async () => {
    seed('SENT');
    await expect(handleStatusWebhook({ messageId: 'wamid.ONE', status: 'FAILED' })).resolves.toBe('FAILURE_LOGGED');
    expect(contact().status).toBe('SENT');
    expect(counters()).toEqual({ delivered: 0, read: 0 });
    const logged = String(mockLogger.warn.mock.calls[0]?.[0]);
    expect(logged).toContain('2217****567');
    expect(logged).not.toContain('221771234567');
  });
});

describe('capture du wamid (sender)', () => {
  const real = jest.requireActual<typeof import('../src/shared/sender')>('../src/shared/sender');

  describe('extractMessageId — extraction tolérante', () => {
    it.each([
      ['Evolution v2 key.id', { key: { remoteJid: 'x@s.whatsapp.net', fromMe: true, id: 'wamid.K' } }, 'wamid.K'],
      ['Cloud API messages[0].id', { messages: [{ id: 'wamid.M' }] }, 'wamid.M'],
      ['enveloppe data.key.id', { data: { key: { id: 'wamid.D' } } }, 'wamid.D'],
      ['espaces autour', { key: { id: '  wamid.T  ' } }, 'wamid.T'],
    ])('%s', (_label, response, expected) => {
      expect(real.extractMessageId(response)).toBe(expected);
    });

    it.each([
      ['null', null],
      ['undefined', undefined],
      ['chaîne', 'ok'],
      ['tableau', [{ key: { id: 'x' } }]],
      ['objet vide', {}],
      ['{ success: true }', { success: true }],
      ['key sans id', { key: {} }],
      ['id non chaîne', { key: { id: 42 } }],
      ['id vide', { key: { id: '   ' } }],
      ['messages vide', { messages: [] }],
      ['messages non tableau', { messages: 'x' }],
      ['id racine ambigu (interne Evolution)', { id: 'internal-1', messageId: 'internal-2' }],
      ['id démesuré', { key: { id: 'x'.repeat(300) } }],
    ])('jamais d’exception, undefined si absent : %s', (_label, response) => {
      expect(() => real.extractMessageId(response)).not.toThrow();
      expect(real.extractMessageId(response)).toBeUndefined();
    });
  });

  describe('variantes *Tracked', () => {
    const template = {
      name: 'promo_approved',
      language: 'fr',
      category: 'MARKETING' as const,
      components: [{ type: 'body' as const, parameters: [{ type: 'text' as const, text: '10%' }] }],
    };

    function senderWith(data: unknown): InstanceType<typeof real.MessageSender> {
      jest.mocked(axios.create).mockReturnValue({ post: jest.fn().mockResolvedValue({ data }) } as never);
      return new real.MessageSender();
    }

    it('sendTemplateTracked : delivered + messageId', async () => {
      const sender = senderWith({ key: { id: 'wamid.TPL' } });
      await expect(sender.sendTemplateTracked('221771234567', template)).resolves.toEqual({
        delivered: true,
        messageId: 'wamid.TPL',
      });
    });

    it('trySendTextTracked : delivered + messageId', async () => {
      const sender = senderWith({ messages: [{ id: 'wamid.TXT' }] });
      await expect(sender.trySendTextTracked('221771234567', 'Bonjour')).resolves.toEqual({
        delivered: true,
        messageId: 'wamid.TXT',
      });
    });

    it('réponse sans identifiant : delivered:true sans messageId, aucune exception', async () => {
      const sender = senderWith({ success: true });
      const outcome = await sender.sendTemplateTracked('221771234567', template);
      expect(outcome).toEqual({ delivered: true });
      expect('messageId' in outcome).toBe(false);
    });

    it('les wrappers booléens sendTemplate / trySendText restent inchangés', async () => {
      const sender = senderWith({ key: { id: 'wamid.W' } });
      await expect(sender.sendTemplate('221771234567', template)).resolves.toBe(true);
      await expect(sender.trySendText('221771234567', 'Bonjour')).resolves.toBe(true);
    });

    it('envoi bloqué par un garde-fou : delivered:false, aucun appel HTTP', async () => {
      const compliance = jest.requireMock('../src/shared/meta.compliance') as {
        enforceOptIn: jest.Mock;
      };
      compliance.enforceOptIn.mockResolvedValueOnce(false);
      const post = jest.fn();
      jest.mocked(axios.create).mockReturnValue({ post } as never);
      const sender = new real.MessageSender();

      await expect(sender.sendTemplateTracked('221771234567', template)).resolves.toEqual({ delivered: false });
      expect(post).not.toHaveBeenCalled();
    });
  });
});
