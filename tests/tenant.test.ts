/**
 * Tenant mono-commerçant : upsert paresseux idempotent, jamais d'écrasement du nom.
 */
const mockUpsert = jest.fn();
const mockFindOrThrow = jest.fn();

jest.mock('../src/config/database', () => ({
  prisma: {
    merchant: {
      upsert: (...a: unknown[]): unknown => mockUpsert(...a),
      findUniqueOrThrow: (...a: unknown[]): unknown => mockFindOrThrow(...a),
    },
  },
}));

import { config } from '../src/config/env';
import { SINGLE_TENANT_MERCHANT_ID, ensureMerchant, getMerchant } from '../src/shared/tenant';

beforeEach(() => {
  mockUpsert.mockReset().mockResolvedValue({});
  mockFindOrThrow.mockReset();
});

describe('ensureMerchant', () => {
  it('upsert avec `update: {}` — le .env n’écrase jamais un nom renommé au dashboard', async () => {
    const id = await ensureMerchant();

    expect(id).toBe(SINGLE_TENANT_MERCHANT_ID);
    expect(id).toBe(config.merchant.id);
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { id },
      create: { id, name: config.merchant.name, phone: config.merchant.phone ?? null },
      update: {},
    });
  });

  it('idempotent : appels répétés = même identifiant', async () => {
    await expect(ensureMerchant()).resolves.toBe(await ensureMerchant());
    expect(mockUpsert).toHaveBeenCalledTimes(2);
  });

  it('une panne de base se propage (pas de faux succès)', async () => {
    mockUpsert.mockRejectedValue(new Error('db down'));
    await expect(ensureMerchant()).rejects.toThrow('db down');
  });
});

describe('getMerchant', () => {
  it('crée au besoin puis lit id / nom / téléphone', async () => {
    mockFindOrThrow.mockResolvedValue({ id: 'admin', name: 'Boutique', phone: '221770000099' });

    await expect(getMerchant()).resolves.toEqual({ id: 'admin', name: 'Boutique', phone: '221770000099' });

    expect(mockUpsert).toHaveBeenCalledTimes(1);
    expect(mockFindOrThrow).toHaveBeenCalledWith({
      where: { id: SINGLE_TENANT_MERCHANT_ID },
      select: { id: true, name: true, phone: true },
    });
  });
});
