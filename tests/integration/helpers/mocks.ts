/**
 * Fabriques `jest.mock` des frontières externes (utilisées par chaque test
 * d'intégration via `jest.mock('…', () => require('./helpers/mocks').xxx)`).
 */
import { fakeDb, fakeRedis, http } from './fakes';

const noop = (): undefined => undefined;
const silentLogger = { info: noop, warn: noop, error: noop, debug: noop };

export const redisModule = {
  redis: fakeRedis,
  redisHealthCheck: async (): Promise<boolean> => {
    try {
      return (await fakeRedis.ping()) === 'PONG';
    } catch {
      return false;
    }
  },
};

export const databaseModule = { prisma: fakeDb.prisma };

export const loggerModule = {
  logger: { ...silentLogger, child: () => silentLogger },
  paymentsLogger: silentLogger,
};

/** `axios` : l'instance du sender (Evolution) et les appels directs (fournisseurs). */
export const axiosModule = {
  __esModule: true,
  default: {
    create: (): { post: typeof http.evolutionPost } => ({
      post: (path: string, payload: Record<string, unknown>) => http.evolutionPost(path, payload),
    }),
    post: (url: string, body: unknown) => http.providerPost(url, body),
    get: (url: string) => http.providerGet(url),
    isAxiosError: (): boolean => false,
  },
};

export const fedapayModule = {
  FedaPay: { setApiKey: noop, setEnvironment: noop },
  Transaction: { create: noop, retrieve: noop },
};
