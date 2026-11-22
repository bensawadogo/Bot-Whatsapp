/**
 * Client Prisma : journaux de requêtes seulement hors production, événements
 * routés vers winston. @prisma/client est mocké (aucune base).
 */
type Listener = (event: Record<string, unknown>) => void;

const mockListeners = new Map<string, Listener>();
const mockCtor = jest.fn();
const mockDebug = jest.fn();
const mockWarn = jest.fn();
const mockError = jest.fn();

jest.mock('@prisma/client', () => ({
  PrismaClient: jest.fn().mockImplementation((...args: unknown[]) => {
    mockCtor(...args);
    return { $on: (event: string, listener: Listener): void => void mockListeners.set(event, listener) };
  }),
}));
jest.mock('../src/config/logger', () => ({
  logger: {
    info: jest.fn(),
    debug: (...a: unknown[]): void => mockDebug(...a),
    warn: (...a: unknown[]): void => mockWarn(...a),
    error: (...a: unknown[]): void => mockError(...a),
  },
}));

function load(isProduction: boolean): void {
  jest.isolateModules(() => {
    jest.doMock('../src/config/env', () => ({ config: { server: { isProduction } } }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../src/config/database');
  });
}

beforeEach(() => {
  mockListeners.clear();
  for (const fn of [mockCtor, mockDebug, mockWarn, mockError]) fn.mockReset();
});

describe('niveaux de journalisation', () => {
  it('développement : requêtes, avertissements et erreurs (en événements)', () => {
    load(false);
    expect(mockCtor.mock.calls[0][0].log).toEqual([
      { emit: 'event', level: 'query' },
      { emit: 'event', level: 'warn' },
      { emit: 'event', level: 'error' },
    ]);
  });

  it('PRODUCTION : jamais d’événement « query » (performances, pas de données dans les logs)', () => {
    load(true);
    const levels = (mockCtor.mock.calls[0][0].log as { level: string }[]).map((l) => l.level);
    expect(levels).toEqual(['warn', 'error']);
  });
});

describe('routage vers winston', () => {
  it('query → debug (durée + SQL), warn → warn, error → error', () => {
    load(false);

    mockListeners.get('query')?.({ duration: 12, query: 'SELECT 1' });
    mockListeners.get('warn')?.({ message: 'lent' });
    mockListeners.get('error')?.({ message: 'connexion perdue' });

    expect(mockDebug).toHaveBeenCalledWith('Prisma query (12ms) : SELECT 1');
    expect(mockWarn).toHaveBeenCalledWith('Prisma : lent');
    expect(mockError).toHaveBeenCalledWith('Prisma : connexion perdue');
  });
});
