/**
 * Client Redis : configuration par environnement, journaux limités (anti-bruit)
 * et health check. ioredis est mocké (aucune connexion).
 */
type Handler = (...args: unknown[]) => void;

const mockHandlers = new Map<string, Handler>();
const mockPing = jest.fn();
const mockCtor = jest.fn();
const mockInfo = jest.fn();
const mockWarn = jest.fn();
const mockError = jest.fn();

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((...args: unknown[]) => {
    mockCtor(...args);
    return {
      on: (event: string, handler: Handler): void => void mockHandlers.set(event, handler),
      ping: (...a: unknown[]): unknown => mockPing(...a),
    };
  }),
}));
jest.mock('../src/config/logger', () => ({
  logger: {
    info: (...a: unknown[]): void => mockInfo(...a),
    warn: (...a: unknown[]): void => mockWarn(...a),
    error: (...a: unknown[]): void => mockError(...a),
    debug: jest.fn(),
  },
}));

function load(): typeof import('../src/config/redis') {
  let mod!: typeof import('../src/config/redis');
  jest.isolateModules(() => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    mod = require('../src/config/redis');
  });
  return mod;
}

beforeEach(() => {
  mockHandlers.clear();
  for (const fn of [mockPing, mockCtor, mockInfo, mockWarn, mockError]) fn.mockReset();
  jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
});

afterEach(() => {
  jest.restoreAllMocks();
  process.env.NODE_ENV = 'test';
});

describe('options de connexion', () => {
  it('en test : pas de connexion immédiate, pas de file hors ligne, pas de reconnexion', () => {
    load();
    const [url, options] = mockCtor.mock.calls[0] as [string, Record<string, unknown>];
    expect(url).toContain('redis://');
    expect(options).toMatchObject({ lazyConnect: true, enableOfflineQueue: false, retryStrategy: null, maxRetriesPerRequest: 3 });
  });

  it('hors test : reconnexion avec backoff plafonné à 2 s', () => {
    process.env.NODE_ENV = 'production';
    load();
    const options = mockCtor.mock.calls[0][1] as { lazyConnect: boolean; retryStrategy: (n: number) => number };
    expect(options.lazyConnect).toBe(false);
    expect(options.retryStrategy(1)).toBe(50);
    expect(options.retryStrategy(10)).toBe(500);
    expect(options.retryStrategy(1000)).toBe(2000);
  });
});

describe('journaux (anti-bruit pendant une panne)', () => {
  it('« connect » journalise', () => {
    load();
    mockHandlers.get('connect')?.();
    expect(mockInfo).toHaveBeenCalledWith('Redis connecté');
  });

  it('erreurs : une seule trace par fenêtre de 30 s, puis de nouveau après', () => {
    load();
    const onError = mockHandlers.get('error') as Handler;
    const now = jest.spyOn(Date, 'now');

    now.mockReturnValue(1_000_000);
    onError(new Error('ECONNREFUSED'));
    now.mockReturnValue(1_010_000); // +10 s
    onError(new Error('ECONNREFUSED'));
    now.mockReturnValue(1_020_000); // +20 s
    onError(new Error('ECONNREFUSED'));
    expect(mockError).toHaveBeenCalledTimes(1);

    now.mockReturnValue(1_040_000); // +40 s
    onError(new Error('ECONNREFUSED'));
    expect(mockError).toHaveBeenCalledTimes(2);
    expect(String(mockError.mock.calls[1][0])).toContain('ECONNREFUSED');
  });

  it('reconnexions : même limitation ; « connect » réarme les compteurs', () => {
    load();
    const onReconnecting = mockHandlers.get('reconnecting') as Handler;
    const now = jest.spyOn(Date, 'now');

    now.mockReturnValue(1_000_000);
    onReconnecting();
    now.mockReturnValue(1_005_000);
    onReconnecting();
    expect(mockWarn).toHaveBeenCalledTimes(1);

    mockHandlers.get('connect')?.(); // reconnecté : les compteurs repartent à zéro
    now.mockReturnValue(1_006_000);
    onReconnecting();
    expect(mockWarn).toHaveBeenCalledTimes(2);
  });
});

describe('redisHealthCheck', () => {
  it('PONG → true', async () => {
    mockPing.mockResolvedValue('PONG');
    await expect(load().redisHealthCheck()).resolves.toBe(true);
  });

  it('réponse inattendue → false', async () => {
    mockPing.mockResolvedValue('NOPE');
    await expect(load().redisHealthCheck()).resolves.toBe(false);
  });

  it('exception (Redis injoignable) → false, jamais d’exception', async () => {
    mockPing.mockRejectedValue(new Error('ECONNREFUSED'));
    await expect(load().redisHealthCheck()).resolves.toBe(false);
  });
});
