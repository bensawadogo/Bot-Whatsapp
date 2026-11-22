/**
 * Tests — ConfigService (configuration du commerçant, MODULE 3).
 * Prisma et Redis sont mockés (aucune connexion réelle). `config/env` est
 * remplacé par un objet déterministe : le résultat ne dépend pas d'un `.env` local.
 */
import { config } from '../src/config/env';
import { prisma } from '../src/config/database';
import { redis } from '../src/config/redis';
import { logger } from '../src/config/logger';
import { ConfigService } from '../src/shared/config.service';
import { ensureMerchant } from '../src/shared/tenant';

jest.mock('../src/config/env', () => ({
  config: {
    redis: { prefix: 'test:' },
    merchant: {
      id: 'admin',
      name: 'Boutique .env',
      phone: '221770000000',
      timezone: 'Africa/Dakar',
      openHour: undefined,
      closeHour: undefined,
    },
    payment: {
      direct: { waveNumber: '221771111111', orangeNumber: undefined, moovNumber: undefined },
      pawapay: { apiToken: undefined },
    },
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: { merchantConfig: { findUnique: jest.fn(), upsert: jest.fn() } },
}));
jest.mock('../src/config/redis', () => ({
  redis: { get: jest.fn(), set: jest.fn(), del: jest.fn() },
}));
jest.mock('../src/shared/tenant', () => ({
  SINGLE_TENANT_MERCHANT_ID: 'admin',
  ensureMerchant: jest.fn(),
}));

/** Vue mutable de la config mockée (valeurs réinitialisées avant chaque test). */
const mockEnv = config as unknown as {
  merchant: { phone: string | undefined; openHour: number | undefined; closeHour: number | undefined };
  payment: { direct: { waveNumber: string | undefined }; pawapay: { apiToken: string | undefined } };
};

const db = prisma.merchantConfig as unknown as {
  findUnique: jest.Mock;
  upsert: jest.Mock;
};
const redisMock = redis as unknown as { get: jest.Mock; set: jest.Mock; del: jest.Mock };
const ensureMerchantMock = ensureMerchant as jest.Mock;
const warnMock = logger.warn as jest.Mock;

const CACHE_KEY = 'test:config:admin';

/** Ligne Prisma complète telle que renvoyée par `merchantConfig`. */
function dbRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    merchantId: 'admin',
    businessName: 'Boutique Dashboard',
    businessDescription: null,
    logoUrl: null,
    openHour: 8,
    closeHour: 20,
    timezone: 'Africa/Abidjan',
    closedDays: '[0]',
    welcomeMessage: 'Bienvenue',
    closedMessage: null,
    thankYouMessage: null,
    paymentMode: 'DIRECT',
    waveNumber: '221772222222',
    orangeNumber: null,
    moovNumber: null,
    pawaPayToken: 'pawa-secret',
    deliveryEnabled: true,
    deliveryZones: '["Plateau","Cocody"]',
    deliveryFee: 1500,
    codEnabled: false,
    defaultLanguage: 'fr',
    supportedLanguages: '["fr","en"]',
    notifyMerchantOrders: true,
    merchantNotifPhone: null,
    waPhoneNumberId: null,
    waAccessToken: null,
    ...overrides,
  };
}

/** Faux Redis en mémoire (get/set/del) branché sur les mocks. */
const store = new Map<string, string>();

beforeEach(() => {
  store.clear();
  mockEnv.merchant.phone = '221770000000';
  mockEnv.merchant.openHour = undefined;
  mockEnv.merchant.closeHour = undefined;
  mockEnv.payment.direct.waveNumber = '221771111111';
  mockEnv.payment.pawapay.apiToken = undefined;

  redisMock.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.set.mockImplementation(async (key: string, value: string) => {
    store.set(key, value);
    return 'OK';
  });
  redisMock.del.mockImplementation(async (key: string) => (store.delete(key) ? 1 : 0));
  db.findUnique.mockReset();
  db.upsert.mockReset();
  ensureMerchantMock.mockReset();
  ensureMerchantMock.mockResolvedValue('admin');
});

describe('ConfigService.getConfig', () => {
  it('sans ligne en base : repli sur .env, isConfigured=false, COD par défaut', async () => {
    db.findUnique.mockResolvedValue(null);

    const cfg = await new ConfigService().getConfig();

    expect(cfg.isConfigured).toBe(false);
    expect(cfg.businessName).toBe('Boutique .env');
    expect(cfg.paymentMode).toBe('COD');
    expect(cfg.codEnabled).toBe(true);
    expect(cfg.waveNumber).toBe('221771111111');
    expect(cfg.orangeNumber).toBeNull();
    expect(cfg.merchantNotifPhone).toBe('221770000000');
    expect(cfg.timezone).toBe('Africa/Dakar');
    expect(cfg.deliveryEnabled).toBe(false);
    expect(cfg.supportedLanguages).toEqual(['fr']);
  });

  it('horaires non configurés dans .env : ouvert 24/7 (0 -> 24)', async () => {
    db.findUnique.mockResolvedValue(null);

    const cfg = await new ConfigService().getConfig();

    expect(cfg.openHour).toBe(0);
    expect(cfg.closeHour).toBe(24);
  });

  it('horaires définis dans .env : repris tels quels dans le repli', async () => {
    mockEnv.merchant.openHour = 9;
    mockEnv.merchant.closeHour = 18;
    db.findUnique.mockResolvedValue(null);

    const cfg = await new ConfigService().getConfig();

    expect(cfg.openHour).toBe(9);
    expect(cfg.closeHour).toBe(18);
  });

  it('priorité dashboard > .env : la ligne en base l’emporte et les JSON TEXT sont décodés', async () => {
    db.findUnique.mockResolvedValue(dbRow());

    const cfg = await new ConfigService().getConfig();

    expect(cfg.isConfigured).toBe(true);
    expect(cfg.businessName).toBe('Boutique Dashboard');
    expect(cfg.waveNumber).toBe('221772222222'); // pas celui de .env
    expect(cfg.paymentMode).toBe('DIRECT');
    expect(cfg.closedDays).toEqual([0]);
    expect(cfg.deliveryZones).toEqual(['Plateau', 'Cocody']);
    expect(cfg.supportedLanguages).toEqual(['fr', 'en']);
    expect(cfg.deliveryFee).toBe(1500);
    expect(cfg.codEnabled).toBe(false);
  });

  it('JSON invalide ou non-tableau en base : valeurs par défaut sûres (pas de crash)', async () => {
    db.findUnique.mockResolvedValue(
      dbRow({ closedDays: '{pas du json', deliveryZones: '"texte"', supportedLanguages: '' }),
    );

    const cfg = await new ConfigService().getConfig();

    expect(cfg.closedDays).toEqual([]);
    expect(cfg.deliveryZones).toEqual([]);
    expect(cfg.supportedLanguages).toEqual(['fr']);
  });

  it('met la config en cache 1 h sous {prefix}config:{merchantId}', async () => {
    db.findUnique.mockResolvedValue(dbRow());

    await new ConfigService().getConfig();

    expect(redisMock.set).toHaveBeenCalledWith(CACHE_KEY, expect.any(String), 'EX', 3600);
    expect(JSON.parse(store.get(CACHE_KEY) as string).businessName).toBe('Boutique Dashboard');
  });

  it('cache chaud : aucune requête PostgreSQL au second appel', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    const svc = new ConfigService();

    const first = await svc.getConfig();
    const second = await svc.getConfig();

    expect(second).toEqual(first);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('met aussi en cache le repli .env (pas de requête DB à chaque message avant onboarding)', async () => {
    db.findUnique.mockResolvedValue(null);
    const svc = new ConfigService();

    await svc.getConfig();
    const second = await svc.getConfig();

    expect(second.isConfigured).toBe(false);
    expect(db.findUnique).toHaveBeenCalledTimes(1);
  });

  it('erreur PostgreSQL : ne throw pas, retombe sur .env et logue un warning', async () => {
    db.findUnique.mockRejectedValue(new Error('connexion refusée'));

    const cfg = await new ConfigService().getConfig();

    expect(cfg.isConfigured).toBe(false);
    expect(cfg.businessName).toBe('Boutique .env');
    expect(warnMock).toHaveBeenCalledWith(expect.stringContaining('connexion refusée'));
    // Un échec ne doit pas empoisonner le cache avec la config de repli
    expect(redisMock.set).not.toHaveBeenCalled();
  });

  it('erreur Redis : ne throw jamais', async () => {
    redisMock.get.mockRejectedValue(new Error('redis down'));

    await expect(new ConfigService().getConfig()).resolves.toMatchObject({ merchantId: 'admin' });
  });

  it('utilise le merchantId demandé pour la clé de cache et la requête', async () => {
    db.findUnique.mockResolvedValue(dbRow({ merchantId: 'm2' }));

    await new ConfigService().getConfig('m2');

    expect(db.findUnique).toHaveBeenCalledWith({ where: { merchantId: 'm2' } });
    expect(redisMock.get).toHaveBeenCalledWith('test:config:m2');
  });
});

describe('ConfigService.isConfigured', () => {
  it('true quand une ligne existe', async () => {
    db.findUnique.mockResolvedValue({ merchantId: 'admin' });

    await expect(new ConfigService().isConfigured()).resolves.toBe(true);
    expect(db.findUnique).toHaveBeenCalledWith({
      where: { merchantId: 'admin' },
      select: { merchantId: true },
    });
  });

  it('false quand aucune ligne (onboarding à faire)', async () => {
    db.findUnique.mockResolvedValue(null);

    await expect(new ConfigService().isConfigured()).resolves.toBe(false);
  });

  it('false (sans throw) sur erreur DB, avec warning', async () => {
    db.findUnique.mockRejectedValue(new Error('timeout'));

    await expect(new ConfigService().isConfigured()).resolves.toBe(false);
    expect(warnMock).toHaveBeenCalled();
  });

  it('ne lit pas le cache : reflète la base même si le cache contient le repli', async () => {
    store.set(CACHE_KEY, JSON.stringify({ isConfigured: false }));
    db.findUnique.mockResolvedValue({ merchantId: 'admin' });

    await expect(new ConfigService().isConfigured()).resolves.toBe(true);
  });
});

describe('ConfigService.invalidate', () => {
  it('supprime la clé de cache : la lecture suivante retourne à la base', async () => {
    db.findUnique.mockResolvedValueOnce(dbRow({ businessName: 'Ancien' }));
    const svc = new ConfigService();
    await svc.getConfig();

    await svc.invalidate();
    expect(store.has(CACHE_KEY)).toBe(false);

    db.findUnique.mockResolvedValueOnce(dbRow({ businessName: 'Nouveau' }));
    const cfg = await svc.getConfig();
    expect(cfg.businessName).toBe('Nouveau');
    expect(db.findUnique).toHaveBeenCalledTimes(2);
  });

  it('avale l’erreur Redis (ne casse pas l’appelant)', async () => {
    redisMock.del.mockRejectedValue(new Error('redis down'));

    await expect(new ConfigService().invalidate()).resolves.toBeUndefined();
  });
});

describe('ConfigService.updateConfig', () => {
  it('crée le commerçant au besoin (ensureMerchant) avant l’upsert', async () => {
    db.findUnique.mockResolvedValue(null);
    db.upsert.mockResolvedValue(dbRow());

    await new ConfigService().updateConfig({ businessName: 'X' });

    expect(ensureMerchantMock).toHaveBeenCalledTimes(1);
    expect(ensureMerchantMock.mock.invocationCallOrder[0]).toBeLessThan(
      db.upsert.mock.invocationCallOrder[0] as number,
    );
  });

  it('upsert partiel : seuls les champs fournis sont écrits, businessName est trimé', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    db.upsert.mockResolvedValue(dbRow({ businessName: 'Chez Awa', deliveryFee: 2000 }));

    await new ConfigService().updateConfig({ businessName: '  Chez Awa  ', deliveryFee: 2000 });

    const arg = db.upsert.mock.calls[0]?.[0] as {
      where: unknown;
      create: Record<string, unknown>;
      update: Record<string, unknown>;
    };
    expect(arg.where).toEqual({ merchantId: 'admin' });
    expect(arg.update).toEqual({ businessName: 'Chez Awa', deliveryFee: 2000 });
    expect(arg.create).toMatchObject({ merchantId: 'admin', businessName: 'Chez Awa', deliveryFee: 2000 });
  });

  it('sérialise les tableaux en JSON TEXT', async () => {
    db.findUnique.mockResolvedValue(null);
    db.upsert.mockResolvedValue(dbRow());

    await new ConfigService().updateConfig({
      closedDays: [0, 6],
      deliveryZones: ['A', 'B'],
      supportedLanguages: ['fr', 'wo'],
    });

    const arg = db.upsert.mock.calls[0]?.[0] as { update: Record<string, unknown> };
    expect(arg.update).toEqual({
      closedDays: '[0,6]',
      deliveryZones: '["A","B"]',
      supportedLanguages: '["fr","wo"]',
    });
  });

  it('une valeur falsy explicite (false, 0, null) est bien écrite, pas ignorée', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    db.upsert.mockResolvedValue(dbRow());

    await new ConfigService().updateConfig({
      codEnabled: false,
      deliveryFee: 0,
      waveNumber: null,
      notifyMerchantOrders: false,
    });

    const arg = db.upsert.mock.calls[0]?.[0] as { update: Record<string, unknown> };
    expect(arg.update).toEqual({
      codEnabled: false,
      deliveryFee: 0,
      waveNumber: null,
      notifyMerchantOrders: false,
    });
  });

  it('un champ undefined n’écrase rien', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    db.upsert.mockResolvedValue(dbRow());

    await new ConfigService().updateConfig({ businessName: undefined, deliveryFee: undefined });

    const arg = db.upsert.mock.calls[0]?.[0] as { update: Record<string, unknown> };
    expect(arg.update).toEqual({});
  });

  it('première création sans businessName : repli sur le nom courant (.env)', async () => {
    db.findUnique.mockResolvedValue(null);
    db.upsert.mockResolvedValue(dbRow());

    await new ConfigService().updateConfig({ openHour: 9 });

    const arg = db.upsert.mock.calls[0]?.[0] as { create: Record<string, unknown> };
    expect(arg.create).toMatchObject({ merchantId: 'admin', businessName: 'Boutique .env', openHour: 9 });
  });

  it('rafraîchit le cache avec la nouvelle valeur (visible au message suivant sans requête DB)', async () => {
    db.findUnique.mockResolvedValueOnce(dbRow({ businessName: 'Ancien' }));
    const svc = new ConfigService();
    await svc.getConfig(); // remplit le cache avec l'ancien nom

    db.upsert.mockResolvedValue(dbRow({ businessName: 'Nouveau' }));
    const updated = await svc.updateConfig({ businessName: 'Nouveau' });

    expect(updated.businessName).toBe('Nouveau');
    expect(updated.isConfigured).toBe(true);
    expect(redisMock.set).toHaveBeenLastCalledWith(CACHE_KEY, expect.any(String), 'EX', 3600);

    const reread = await svc.getConfig();
    expect(reread.businessName).toBe('Nouveau');
    expect(db.findUnique).toHaveBeenCalledTimes(1); // aucun nouvel aller-retour DB
  });

  it('sortie du repli : après le premier upsert, isConfigured passe à true dans le cache', async () => {
    db.findUnique.mockResolvedValue(null);
    const svc = new ConfigService();
    expect((await svc.getConfig()).isConfigured).toBe(false);

    db.upsert.mockResolvedValue(dbRow());
    await svc.updateConfig({ businessName: 'Chez Awa' });

    expect((await svc.getConfig()).isConfigured).toBe(true);
  });

  it('propage l’erreur DB (l’appelant doit savoir que l’écriture a échoué) sans toucher au cache', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    db.upsert.mockRejectedValue(new Error('contrainte violée'));
    store.set(CACHE_KEY, JSON.stringify({ businessName: 'Ancien' }));
    redisMock.set.mockClear();

    await expect(new ConfigService().updateConfig({ businessName: 'X' })).rejects.toThrow('contrainte violée');
    expect(redisMock.set).not.toHaveBeenCalled();
    expect(JSON.parse(store.get(CACHE_KEY) as string).businessName).toBe('Ancien');
  });

  it('panne Redis APRÈS l’écriture en base : pas d’erreur, ancien cache purgé', async () => {
    db.findUnique.mockResolvedValue(dbRow());
    db.upsert.mockResolvedValue(dbRow({ businessName: 'Nouveau' }));
    store.set(CACHE_KEY, JSON.stringify({ businessName: 'Ancien' }));
    redisMock.set.mockRejectedValueOnce(new Error('redis down'));

    const updated = await new ConfigService().updateConfig({ businessName: 'Nouveau' });

    expect(updated.businessName).toBe('Nouveau'); // la base est à jour : succès
    expect(redisMock.del).toHaveBeenCalledWith(CACHE_KEY); // jamais d'ancienne valeur servie
    expect(store.has(CACHE_KEY)).toBe(false);
  });
});

describe('ConfigService.getBusinessName', () => {
  it('retourne le nom du dashboard quand configuré', async () => {
    db.findUnique.mockResolvedValue(dbRow());

    await expect(new ConfigService().getBusinessName()).resolves.toBe('Boutique Dashboard');
  });

  it('retourne le nom de .env avant onboarding', async () => {
    db.findUnique.mockResolvedValue(null);

    await expect(new ConfigService().getBusinessName()).resolves.toBe('Boutique .env');
  });
});

describe('ConfigService.getNotifyPhone', () => {
  it('numéro dédié du dashboard prioritaire sur MERCHANT_PHONE', async () => {
    db.findUnique.mockResolvedValue(dbRow({ merchantNotifPhone: '221779999999' }));

    await expect(new ConfigService().getNotifyPhone()).resolves.toBe('221779999999');
  });

  it('sans numéro dédié : MERCHANT_PHONE', async () => {
    db.findUnique.mockResolvedValue(dbRow({ merchantNotifPhone: null }));

    await expect(new ConfigService().getNotifyPhone()).resolves.toBe('221770000000');
  });

  it('avant onboarding : MERCHANT_PHONE (via la config de repli)', async () => {
    db.findUnique.mockResolvedValue(null);

    await expect(new ConfigService().getNotifyPhone()).resolves.toBe('221770000000');
  });

  it('ni numéro dédié ni MERCHANT_PHONE : null', async () => {
    mockEnv.merchant.phone = undefined;
    db.findUnique.mockResolvedValue(dbRow({ merchantNotifPhone: null }));

    await expect(new ConfigService().getNotifyPhone()).resolves.toBeNull();
  });

  it('erreur DB : retombe sur MERCHANT_PHONE sans throw', async () => {
    db.findUnique.mockRejectedValue(new Error('db down'));

    await expect(new ConfigService().getNotifyPhone()).resolves.toBe('221770000000');
  });
});
