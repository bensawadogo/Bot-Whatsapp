/**
 * Relais SMS — fournisseurs : sélection par SMS_PROVIDER, forme des requêtes
 * Africa's Talking / Twilio (axios simulé, AUCUN appel réel), classement des
 * erreurs (nouvel essai seulement si le SMS n'est certainement pas parti).
 */
const mockPost = jest.fn();
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...args: unknown[]): unknown => mockPost(...args),
    isAxiosError: (err: unknown): boolean => (err as { isAxiosError?: boolean } | null)?.isAxiosError === true,
  },
}));
jest.mock('../src/config/logger', () => ({ logger: mockLogger }));

import {
  AfricasTalkingSmsProvider,
  NoopSmsProvider,
  SmsProviderError,
  TwilioSmsProvider,
  createSmsProvider,
  toE164,
  type SmsProviderSettings,
} from '../src/shared/sms/sms.provider';

const BASE: SmsProviderSettings = {
  provider: 'none',
  senderId: undefined,
  africasTalking: { username: undefined, apiKey: undefined, sandbox: false },
  twilio: { accountSid: undefined, authToken: undefined },
};

function axiosError(status?: number, code?: string): Error {
  return Object.assign(new Error('axios'), {
    isAxiosError: true,
    code,
    response: status === undefined ? undefined : { status },
  });
}

async function sendError(provider: { send: (to: string, text: string) => Promise<unknown> }): Promise<SmsProviderError> {
  try {
    await provider.send('221771234567', 'x');
  } catch (err) {
    return err as SmsProviderError;
  }
  throw new Error('aurait dû échouer');
}

beforeEach(() => {
  mockPost.mockReset();
});

describe('createSmsProvider', () => {
  it('none (défaut) → simulation', () => {
    expect(createSmsProvider(BASE)).toBeInstanceOf(NoopSmsProvider);
  });

  it("africastalking avec identifiants → Africa's Talking", () => {
    const provider = createSmsProvider({
      ...BASE,
      provider: 'africastalking',
      africasTalking: { username: 'shop', apiKey: 'key', sandbox: true },
    });
    expect(provider).toBeInstanceOf(AfricasTalkingSmsProvider);
    expect(provider.name).toBe('africastalking');
  });

  it('twilio avec identifiants et expéditeur → Twilio', () => {
    const provider = createSmsProvider({
      ...BASE,
      provider: 'twilio',
      senderId: '+15550001111',
      twilio: { accountSid: 'AC1', authToken: 'tok' },
    });
    expect(provider).toBeInstanceOf(TwilioSmsProvider);
  });

  it('fournisseur incomplet → simulation + avertissement (jamais un envoi « à moitié »)', () => {
    expect(createSmsProvider({ ...BASE, provider: 'africastalking' })).toBeInstanceOf(NoopSmsProvider);
    expect(
      createSmsProvider({ ...BASE, provider: 'twilio', twilio: { accountSid: 'AC1', authToken: 'tok' } }),
    ).toBeInstanceOf(NoopSmsProvider);
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('incomplet'));
  });
});

describe('NoopSmsProvider', () => {
  it("n'appelle aucun réseau et renvoie un identifiant de simulation", async () => {
    const provider = new NoopSmsProvider();
    const a = await provider.send('221771234567', 'Bonjour');
    const b = await provider.send('221771234567', 'Bonjour');
    expect(a.id).toMatch(/^noop-/);
    expect(a.id).not.toBe(b.id);
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('toE164', () => {
  it('normalise vers « +chiffres »', () => {
    expect(toE164('221 77 123 45 67')).toBe('+221771234567');
    expect(toE164('221771234567@s.whatsapp.net')).toBe('+221771234567');
  });
});

describe("AfricasTalkingSmsProvider", () => {
  const provider = new AfricasTalkingSmsProvider('shop', 'at-key', 'AFRIBOT', false);

  it('POST x-www-form-urlencoded sur /version1/messaging avec apiKey, to E.164 et from', async () => {
    mockPost.mockResolvedValue({
      data: { SMSMessageData: { Recipients: [{ statusCode: 101, status: 'Success', messageId: 'ATPid_1' }] } },
    });

    await expect(provider.send('221771234567', 'Bonjour')).resolves.toEqual({ id: 'ATPid_1' });

    const [url, body, options] = mockPost.mock.calls[0] as [string, string, { headers: Record<string, string> }];
    expect(url).toBe('https://api.africastalking.com/version1/messaging');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      username: 'shop',
      to: '+221771234567',
      message: 'Bonjour',
      from: 'AFRIBOT',
    });
    expect(options.headers).toMatchObject({
      apiKey: 'at-key',
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    });
  });

  it('sandbox → hôte sandbox ; sans Sender ID → pas de champ from', async () => {
    mockPost.mockResolvedValue({ data: { SMSMessageData: { Recipients: [{ statusCode: 102, status: 'Queued' }] } } });
    const sandbox = new AfricasTalkingSmsProvider('sandbox', 'k', undefined, true);

    const result = await sandbox.send('221771234567', 'x');

    expect(result.id).toMatch(/^africastalking-/);
    const [url, body] = mockPost.mock.calls[0] as [string, string];
    expect(url).toBe('https://api.sandbox.africastalking.com/version1/messaging');
    expect(new URLSearchParams(body).has('from')).toBe(false);
  });

  it('refus destinataire temporaire (405 solde insuffisant) → erreur retryable', async () => {
    mockPost.mockResolvedValue({
      data: { SMSMessageData: { Recipients: [{ statusCode: 405, status: 'InsufficientBalance' }] } },
    });
    const err = await sendError(provider);
    expect(err).toBeInstanceOf(SmsProviderError);
    expect(err.retryable).toBe(true);
    expect(err.message).toContain('405');
  });

  it('refus destinataire définitif (403 numéro invalide) → non retryable', async () => {
    mockPost.mockResolvedValue({
      data: { SMSMessageData: { Recipients: [{ statusCode: 403, status: 'InvalidPhoneNumber' }] } },
    });
    expect((await sendError(provider)).retryable).toBe(false);
  });

  it('réponse 2xx illisible → non retryable (le SMS a peut-être été pris)', async () => {
    mockPost.mockResolvedValue({ data: { SMSMessageData: { Recipients: [] } } });
    expect((await sendError(provider)).retryable).toBe(false);
    mockPost.mockResolvedValue({ data: null });
    expect((await sendError(provider)).retryable).toBe(false);
  });

  it('HTTP 429 / 5xx → retryable ; HTTP 401 → non retryable', async () => {
    mockPost.mockRejectedValue(axiosError(503));
    expect((await sendError(provider)).retryable).toBe(true);
    mockPost.mockRejectedValue(axiosError(429));
    expect((await sendError(provider)).retryable).toBe(true);
    mockPost.mockRejectedValue(axiosError(401));
    expect((await sendError(provider)).retryable).toBe(false);
  });

  it('connexion jamais établie → retryable ; délai dépassé (ambigu) → non retryable', async () => {
    mockPost.mockRejectedValue(axiosError(undefined, 'ECONNREFUSED'));
    expect((await sendError(provider)).retryable).toBe(true);
    mockPost.mockRejectedValue(axiosError(undefined, 'ECONNABORTED'));
    const timeout = await sendError(provider);
    expect(timeout.retryable).toBe(false);
    expect(timeout.message).toContain('ECONNABORTED');
  });

  it('erreur non HTTP → non retryable', async () => {
    mockPost.mockRejectedValue(new Error('inattendu'));
    expect((await sendError(provider)).retryable).toBe(false);
  });
});

describe('TwilioSmsProvider', () => {
  it('POST Messages.json en Basic auth avec To / From / Body', async () => {
    mockPost.mockResolvedValue({ data: { sid: 'SM123', status: 'queued' } });
    const provider = new TwilioSmsProvider('AC123', 'tok', '+15550001111');

    await expect(provider.send('221771234567', 'Bonjour')).resolves.toEqual({ id: 'SM123' });

    const [url, body, options] = mockPost.mock.calls[0] as [
      string,
      string,
      { auth: { username: string; password: string } },
    ];
    expect(url).toBe('https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
    expect(Object.fromEntries(new URLSearchParams(body))).toEqual({
      To: '+221771234567',
      Body: 'Bonjour',
      From: '+15550001111',
    });
    expect(options.auth).toEqual({ username: 'AC123', password: 'tok' });
  });

  it('expéditeur « MG… » → MessagingServiceSid au lieu de From', async () => {
    mockPost.mockResolvedValue({ data: { sid: 'SM9' } });
    await new TwilioSmsProvider('AC1', 't', 'MG42').send('221771234567', 'x');
    const params = new URLSearchParams(mockPost.mock.calls[0][1] as string);
    expect(params.get('MessagingServiceSid')).toBe('MG42');
    expect(params.has('From')).toBe(false);
  });

  it('réponse sans sid → non retryable ; HTTP 400 → non retryable ; HTTP 500 → retryable', async () => {
    const provider = new TwilioSmsProvider('AC1', 't', '+1555');
    mockPost.mockResolvedValue({ data: {} });
    expect((await sendError(provider)).retryable).toBe(false);
    mockPost.mockRejectedValue(axiosError(400));
    expect((await sendError(provider)).retryable).toBe(false);
    mockPost.mockRejectedValue(axiosError(500));
    expect((await sendError(provider)).retryable).toBe(true);
  });
});
