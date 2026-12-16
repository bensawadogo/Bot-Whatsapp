/**
 * MessageSender — garde-fous Meta, réessais, templates, enregistrement.
 * axios et la conformité sont mockés : on vérifie CE QUI PART (ou ne part pas)
 * vers Evolution API.
 */
const mockHttpPost = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: (): { post: (...a: unknown[]) => unknown } => ({ post: (...a: unknown[]): unknown => mockHttpPost(...a) }),
    isAxiosError: (e: unknown): boolean => Boolean((e as { isAxiosError?: boolean } | null)?.isAxiosError),
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/history', () => ({ history: { append: jest.fn() } }));
jest.mock('../src/shared/meta.compliance', () => ({
  isInternalRecipient: jest.fn(),
  enforceOptIn: jest.fn(),
  checkMessageCompliance: jest.fn(),
  checkWindowCompliance: jest.fn(),
  isMarketingOptedOut: jest.fn(),
  logConversation: jest.fn(),
}));

import { config } from '../src/config/env';
import { history } from '../src/shared/history';
import * as compliance from '../src/shared/meta.compliance';
import { MessageSender, type TemplateMessage } from '../src/shared/sender';

const c = compliance as jest.Mocked<typeof compliance>;
const mockHistory = history as jest.Mocked<typeof history>;
const INSTANCE = config.evolution.instanceName;
const TO = '221771234567';

let delays: number[];

const axiosError = (status?: number, code?: string): Error =>
  Object.assign(new Error(`HTTP ${status ?? code ?? '?'}`), {
    isAxiosError: true,
    code,
    response: status === undefined ? undefined : { status },
  });

const sender = new MessageSender();
const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

beforeEach(() => {
  mockHttpPost.mockReset().mockResolvedValue({ data: { key: { id: 'wamid-1' } } });
  c.isInternalRecipient.mockReset().mockResolvedValue(false);
  c.enforceOptIn.mockReset().mockResolvedValue(true);
  c.checkMessageCompliance.mockReset().mockReturnValue({ valid: true });
  c.checkWindowCompliance.mockReset().mockResolvedValue({ status: 'IN_WINDOW', remainingMs: 1, lastInboundAt: new Date() });
  c.isMarketingOptedOut.mockReset().mockResolvedValue(false);
  c.logConversation.mockReset().mockResolvedValue(undefined);
  mockHistory.append.mockReset().mockResolvedValue(undefined);

  delays = [];
  jest.spyOn(global, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
    delays.push(ms ?? 0);
    fn();
    return 0 as unknown as NodeJS.Timeout;
  }) as typeof setTimeout);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('garde-fous avant envoi (texte de service)', () => {
  it('autorisé : POST /message/sendText avec numéro et texte', async () => {
    await sender.sendText(TO, 'Bonjour');
    expect(mockHttpPost).toHaveBeenCalledWith(`/message/sendText/${INSTANCE}`, { number: TO, text: 'Bonjour' });
    expect(c.checkMessageCompliance).toHaveBeenCalledWith('Bonjour', 'service');
  });

  it('destinataire INTERNE (commerçant, livreur) : ni opt-in, ni contenu, ni fenêtre 24 h', async () => {
    c.isInternalRecipient.mockResolvedValue(true);
    c.enforceOptIn.mockResolvedValue(false);
    c.checkWindowCompliance.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null });

    await expect(sender.trySendText(TO, 'Nouvelle commande')).resolves.toBe(true);

    expect(mockHttpPost).toHaveBeenCalledTimes(1);
    expect(c.enforceOptIn).not.toHaveBeenCalled();
    expect(c.checkWindowCompliance).not.toHaveBeenCalled();
  });

  it('pas d’opt-in : rien n’est envoyé (jamais le premier message à un inconnu)', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await expect(sender.trySendText(TO, 'Salut')).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('contenu non conforme : bloqué avant l’envoi', async () => {
    c.checkMessageCompliance.mockReturnValue({ valid: false, reason: 'promo' });
    await expect(sender.trySendText(TO, 'PROMO -50%')).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('hors fenêtre 24 h : seuls les templates sont permis → texte bloqué', async () => {
    c.checkWindowCompliance.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: new Date(0) });
    await expect(sender.trySendText(TO, 'Rappel')).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('sendText (sans retour) ne lève pas quand un garde-fou bloque', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await expect(sender.sendText(TO, 'x')).resolves.toBeUndefined();
  });

  it('l’ordre des contrôles : opt-in → contenu → fenêtre (le moins cher d’abord)', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await sender.trySendText(TO, 'x');
    expect(c.checkMessageCompliance).not.toHaveBeenCalled();
    expect(c.checkWindowCompliance).not.toHaveBeenCalled();
  });
});

describe('réessais vers Evolution API', () => {
  it('5xx puis succès : réessaie avec backoff 500 ms puis 1000 ms', async () => {
    mockHttpPost
      .mockRejectedValueOnce(axiosError(503))
      .mockRejectedValueOnce(axiosError(502))
      .mockResolvedValueOnce({ data: { key: { id: 'ok' } } });

    await expect(sender.trySendText(TO, 'Bonjour')).resolves.toBe(true);

    expect(mockHttpPost).toHaveBeenCalledTimes(3);
    expect(delays.filter((d) => d >= 500)).toEqual([500, 1000]);
  });

  it.each([
    ['429 (rate limit)', axiosError(429)],
    ['timeout ECONNABORTED', axiosError(undefined, 'ECONNABORTED')],
    ['timeout ETIMEDOUT', axiosError(undefined, 'ETIMEDOUT')],
  ])('%s : réessayé', async (_label, error) => {
    mockHttpPost.mockRejectedValueOnce(error).mockResolvedValueOnce({ data: {} });
    await expect(sender.trySendText(TO, 'Bonjour')).resolves.toBe(true);
    expect(mockHttpPost).toHaveBeenCalledTimes(2);
  });

  it.each([400, 401, 404])('%i : JAMAIS réessayé (erreur de requête)', async (status) => {
    mockHttpPost.mockRejectedValue(axiosError(status));
    await expect(sender.trySendText(TO, 'Bonjour')).rejects.toThrow(`HTTP ${status}`);
    expect(mockHttpPost).toHaveBeenCalledTimes(1);
  });

  it('erreur non-axios : propagée immédiatement, sans réessai', async () => {
    mockHttpPost.mockRejectedValue(new Error('bug interne'));
    await expect(sender.trySendText(TO, 'Bonjour')).rejects.toThrow('bug interne');
    expect(mockHttpPost).toHaveBeenCalledTimes(1);
  });

  it('5xx persistant : abandon après 3 tentatives et erreur remontée à l’appelant', async () => {
    mockHttpPost.mockRejectedValue(axiosError(500));
    await expect(sender.trySendText(TO, 'Bonjour')).rejects.toThrow('HTTP 500');
    expect(mockHttpPost).toHaveBeenCalledTimes(3);
  });
});

describe('identifiant du message (suivi des accusés de campagne)', () => {
  it('expose le wamid renvoyé par Evolution', async () => {
    mockHttpPost.mockResolvedValue({ data: { key: { id: 'wamid-XYZ' } } });
    await expect(sender.trySendTextTracked(TO, 'Bonjour')).resolves.toEqual({ delivered: true, messageId: 'wamid-XYZ' });
  });

  it('réponse sans identifiant : envoyé, sans messageId', async () => {
    mockHttpPost.mockResolvedValue({ data: {} });
    await expect(sender.trySendTextTracked(TO, 'Bonjour')).resolves.toEqual({ delivered: true });
  });

  it('bloqué : delivered=false, pas de messageId', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await expect(sender.trySendTextTracked(TO, 'Bonjour')).resolves.toEqual({ delivered: false });
  });
});

describe('autres types de messages', () => {
  it('sendCatalogText : filtre « catalog » (pas de filtre lexical) mais opt-in et fenêtre maintenus', async () => {
    await sender.sendCatalogText(TO, 'Préservatifs 500 FCFA');
    expect(c.checkMessageCompliance).toHaveBeenCalledWith('Préservatifs 500 FCFA', 'catalog');

    c.enforceOptIn.mockResolvedValue(false);
    mockHttpPost.mockClear();
    await sender.sendCatalogText(TO, 'x');
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('sendImage : média + légende ; sans légende, l’URL sert de contrôle', async () => {
    await sender.sendImage(TO, 'https://cdn.test/riz.jpg', 'Riz 5kg');
    expect(mockHttpPost).toHaveBeenCalledWith(`/message/sendMedia/${INSTANCE}`, {
      number: TO,
      mediatype: 'image',
      media: 'https://cdn.test/riz.jpg',
      caption: 'Riz 5kg',
    });

    mockHttpPost.mockClear();
    await sender.sendImage(TO, 'https://cdn.test/riz.jpg');
    expect(mockHttpPost.mock.calls[0][1]).not.toHaveProperty('caption');
  });

  it('sendList : une section « Produits » avec une ligne par article', async () => {
    await sender.sendList(TO, 'Notre catalogue', [
      { productId: 'p1', title: '1. Riz — 2 500 FCFA', description: '5 kg' },
      { productId: 'p2', title: '2. Huile' },
    ]);
    const [path, payload] = mockHttpPost.mock.calls[0] as [string, { sections: { rows: Record<string, unknown>[] }[] }];
    expect(path).toBe(`/message/sendList/${INSTANCE}`);
    expect(payload.sections[0].rows).toEqual([
      { rowId: 'p1', title: '1. Riz — 2 500 FCFA', description: '5 kg' },
      { rowId: 'p2', title: '2. Huile' },
    ]);
  });

  it('sendButtons : un bouton « reply » par choix', async () => {
    await sender.sendButtons(TO, 'Que voulez-vous faire ?', [
      { id: 'order', label: 'Commander' },
      { id: 'back', label: 'Retour' },
    ]);
    const [path, payload] = mockHttpPost.mock.calls[0] as [string, { message: string; buttons: { displayText: string; type: string }[] }];
    expect(path).toBe(`/message/sendButtons/${INSTANCE}`);
    expect(payload.message).toBe('Que voulez-vous faire ?');
    expect(payload.buttons.map((b) => [b.displayText, b.type])).toEqual([['Commander', 'reply'], ['Retour', 'reply']]);
  });
});

describe('templates (seul envoi permis hors fenêtre 24 h)', () => {
  const template = (over: Partial<TemplateMessage> = {}): TemplateMessage => ({
    name: 'order_confirmation_afribot',
    language: 'fr',
    category: 'UTILITY',
    components: [{ type: 'body', parameters: [{ type: 'text', text: '#AB12' }, { type: 'text', text: '5000' }] }],
    ...over,
  });

  it('autorisé HORS fenêtre : la fenêtre 24 h n’est pas consultée', async () => {
    c.checkWindowCompliance.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null });

    await expect(sender.sendTemplate(TO, template())).resolves.toBe(true);

    expect(c.checkWindowCompliance).not.toHaveBeenCalled();
    expect(mockHttpPost).toHaveBeenCalledWith(`/message/sendTemplate/${INSTANCE}`, {
      number: TO,
      name: 'order_confirmation_afribot',
      language: 'fr',
      components: template().components,
    });
  });

  it('expose le wamid (suivi des campagnes)', async () => {
    mockHttpPost.mockResolvedValue({ data: { key: { id: 'wamid-T' } } });
    await expect(sender.sendTemplateTracked(TO, template())).resolves.toEqual({ delivered: true, messageId: 'wamid-T' });
  });

  it('sans nom : refusé', async () => {
    await expect(sender.sendTemplate(TO, template({ name: '   ' }))).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('sans opt-in : refusé même pour un template', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await expect(sender.sendTemplate(TO, template())).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('template MARKETING vers un client désinscrit (STOP) : refusé', async () => {
    c.isMarketingOptedOut.mockResolvedValue(true);
    await expect(sender.sendTemplate(TO, template({ category: 'MARKETING' }))).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('template UTILITY vers un client désinscrit du marketing : autorisé (message de service)', async () => {
    c.isMarketingOptedOut.mockResolvedValue(true);
    await expect(sender.sendTemplate(TO, template({ category: 'UTILITY' }))).resolves.toBe(true);
    expect(c.isMarketingOptedOut).not.toHaveBeenCalled();
  });

  it('variables non conformes (ex. raccourcisseur d’URL) : refusé', async () => {
    c.checkMessageCompliance.mockReturnValue({ valid: false, reason: 'URL raccourcie' });
    await expect(sender.sendTemplate(TO, template())).resolves.toBe(false);
    expect(c.checkMessageCompliance).toHaveBeenCalledWith('#AB12\n5000', 'template');
  });

  it('template sans variable : pas de contrôle de contenu, envoyé', async () => {
    await expect(sender.sendTemplate(TO, template({ components: [{ type: 'body', parameters: [] }] }))).resolves.toBe(true);
    expect(c.checkMessageCompliance).not.toHaveBeenCalled();
  });
});

describe('enregistrement en arrière-plan', () => {
  it('journalise le message sortant (historique + journal durable)', async () => {
    await sender.sendText(TO, 'Bonjour');
    await flush();

    expect(mockHistory.append).toHaveBeenCalledWith(TO, { fromMe: true, text: 'Bonjour', type: 'text' });
    expect(c.logConversation).toHaveBeenCalledWith({ phone: TO, fromMe: true, text: 'Bonjour', type: 'text' });
  });

  it('un échec d’historique ou de journal ne casse JAMAIS l’envoi', async () => {
    mockHistory.append.mockRejectedValue(new Error('redis down'));
    c.logConversation.mockRejectedValue(new Error('db down'));

    await expect(sender.trySendText(TO, 'Bonjour')).resolves.toBe(true);
    await flush();

    expect(mockHttpPost).toHaveBeenCalledTimes(1);
  });

  it('un message BLOQUÉ n’est pas journalisé comme envoyé', async () => {
    c.enforceOptIn.mockResolvedValue(false);
    await sender.sendText(TO, 'Bonjour');
    await flush();
    expect(c.logConversation).not.toHaveBeenCalled();
  });
});

describe('sendDocument (reçu PDF)', () => {
  const PDF = Buffer.from('%PDF-1.4\n%%EOF\n', 'ascii');

  it('POST /message/sendMedia en document base64 (mimetype, nom, légende) puis journalise', async () => {
    await expect(
      sender.sendDocument(TO, { data: PDF, fileName: 'recu-ab12cd34.pdf', mimetype: 'application/pdf', caption: 'Reçu' }),
    ).resolves.toBe(true);
    expect(mockHttpPost).toHaveBeenCalledWith(`/message/sendMedia/${INSTANCE}`, {
      number: TO,
      mediatype: 'document',
      mimetype: 'application/pdf',
      fileName: 'recu-ab12cd34.pdf',
      media: PDF.toString('base64'),
      caption: 'Reçu',
    });
    // Message de service : la légende passe le contrôle de contenu + la fenêtre 24 h.
    expect(c.checkMessageCompliance).toHaveBeenCalledWith('Reçu', 'service');
    expect(c.checkWindowCompliance).toHaveBeenCalledWith(TO);
    await flush();
    expect(mockHistory.append).toHaveBeenCalledWith(TO, {
      fromMe: true,
      text: '[document recu-ab12cd34.pdf] Reçu',
      type: 'document',
    });
  });

  it('sans légende : pas de champ caption, le nom de fichier sert de contrôle', async () => {
    await sender.sendDocument(TO, { data: PDF, fileName: 'recu.pdf', mimetype: 'application/pdf' });
    expect(mockHttpPost.mock.calls[0][1]).not.toHaveProperty('caption');
    expect(c.checkMessageCompliance).toHaveBeenCalledWith('recu.pdf', 'service');
  });

  it('hors fenêtre 24 h : bloqué (false), rien ne part', async () => {
    c.checkWindowCompliance.mockResolvedValue({ status: 'OUT_WINDOW', remainingMs: 0, lastInboundAt: null });
    await expect(
      sender.sendDocument(TO, { data: PDF, fileName: 'recu.pdf', mimetype: 'application/pdf' }),
    ).resolves.toBe(false);
    expect(mockHttpPost).not.toHaveBeenCalled();
  });

  it('erreur Evolution non réessayable : propagée à l’appelant (qui décide du « au mieux »)', async () => {
    mockHttpPost.mockRejectedValue(axiosError(400));
    await expect(
      sender.sendDocument(TO, { data: PDF, fileName: 'recu.pdf', mimetype: 'application/pdf' }),
    ).rejects.toThrow('HTTP 400');
  });
});
