/**
 * Vérification anti-fraude des paiements (payment.verify.ts).
 * On ne fait JAMAIS confiance au webhook : statut ET montant viennent du fournisseur.
 */
const mockPost = jest.fn();
const mockGet = jest.fn();
const mockRetrieve = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    post: (...a: unknown[]): unknown => mockPost(...a),
    get: (...a: unknown[]): unknown => mockGet(...a),
  },
}));
jest.mock('fedapay', () => ({
  FedaPay: { setApiKey: jest.fn(), setEnvironment: jest.fn() },
  Transaction: { retrieve: (...a: unknown[]): unknown => mockRetrieve(...a) },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({ prisma: {} }));

import { config } from '../src/config/env';
import { verifyPayment } from '../src/modules/payments/payment.verify';
import { PaymentProvider } from '../src/modules/payments/payment.types';

const cp = config.payment.cinetpay as { siteId?: string | undefined; apiKey?: string | undefined };
const fp = config.payment.fedapay as { secretKey?: string | undefined };
const pp = config.payment.pawapay as { apiToken?: string | undefined };
const original = { cpSite: cp.siteId, cpKey: cp.apiKey, fpKey: fp.secretKey, ppToken: pp.apiToken };

beforeEach(() => {
  mockPost.mockReset();
  mockGet.mockReset();
  mockRetrieve.mockReset();
  cp.siteId = 'site-1';
  cp.apiKey = 'key-1';
  fp.secretKey = 'sk_test';
  pp.apiToken = 'pawa-token';
});

afterAll(() => {
  cp.siteId = original.cpSite;
  cp.apiKey = original.cpKey;
  fp.secretKey = original.fpKey;
  pp.apiToken = original.ppToken;
});

const NOT_VERIFIED = { ok: false, status: 'UNKNOWN', amount: null };

describe('CinetPay', () => {
  const verify = (): ReturnType<typeof verifyPayment> => verifyPayment('TX-1', PaymentProvider.CINETPAY);

  it('ACCEPTED + code 00 → ok, montant entier', async () => {
    mockPost.mockResolvedValue({ data: { code: '00', data: { status: 'ACCEPTED', amount: '5000' } } });
    await expect(verify()).resolves.toEqual({ ok: true, status: 'ACCEPTED', amount: 5000 });
    expect(mockPost.mock.calls[0][0]).toContain('/payment/check');
    expect(mockPost.mock.calls[0][1]).toMatchObject({ transaction_id: 'TX-1', site_id: 'site-1', apikey: 'key-1' });
  });

  it('statut insensible à la casse', async () => {
    mockPost.mockResolvedValue({ data: { code: '00', data: { status: 'accepted', amount: 100 } } });
    await expect(verify()).resolves.toMatchObject({ ok: true, status: 'ACCEPTED' });
  });

  it.each(['REFUSED', 'WAITING_FOR_CUSTOMER', 'CANCELED', ''])('statut %p → non payé', async (status) => {
    mockPost.mockResolvedValue({ data: { code: '00', data: { status, amount: '5000' } } });
    await expect(verify()).resolves.toMatchObject({ ok: false });
  });

  it('code ≠ 00 (transaction introuvable) → non payé même si le statut dit ACCEPTED', async () => {
    mockPost.mockResolvedValue({ data: { code: '627', data: { status: 'ACCEPTED', amount: '5000' } } });
    await expect(verify()).resolves.toMatchObject({ ok: false });
  });

  it.each([
    [undefined, null],
    ['', null],
    ['abc', null],
    ['4999.6', 5000],
    [2500, 2500],
  ])('montant %p → %p', async (raw, expected) => {
    mockPost.mockResolvedValue({ data: { code: '00', data: { status: 'ACCEPTED', amount: raw } } });
    await expect(verify()).resolves.toMatchObject({ amount: expected });
  });

  it('erreur réseau → NOT_VERIFIED, jamais d’exception ni de validation par défaut', async () => {
    mockPost.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(verify()).resolves.toEqual(NOT_VERIFIED);
  });

  it('configuration incomplète → lève (plutôt que de valider à l’aveugle)', async () => {
    cp.apiKey = undefined;
    await expect(verify()).rejects.toThrow('CinetPay incomplète');
    expect(mockPost).not.toHaveBeenCalled();
  });
});

describe('FedaPay', () => {
  const verify = (): ReturnType<typeof verifyPayment> => verifyPayment('42', PaymentProvider.FEDAPAY);

  it.each(['approved', 'transferred', 'APPROVED'])('statut %s → payé', async (status) => {
    mockRetrieve.mockResolvedValue({ status, amount: 5000 });
    await expect(verify()).resolves.toMatchObject({ ok: true, amount: 5000 });
  });

  it.each(['pending', 'declined', 'canceled', 'refunded', ''])('statut %p → non payé (refunded = argent reparti)', async (status) => {
    mockRetrieve.mockResolvedValue({ status, amount: 5000 });
    await expect(verify()).resolves.toMatchObject({ ok: false });
  });

  it('montant en chaîne converti', async () => {
    mockRetrieve.mockResolvedValue({ status: 'approved', amount: '3000' });
    await expect(verify()).resolves.toMatchObject({ amount: 3000 });
  });

  it('erreur du SDK → NOT_VERIFIED', async () => {
    mockRetrieve.mockRejectedValue(new Error('404'));
    await expect(verify()).resolves.toEqual(NOT_VERIFIED);
  });

  it('clé secrète absente → lève', async () => {
    fp.secretKey = undefined;
    await expect(verify()).rejects.toThrow('FedaPay incomplète');
  });
});

describe('PawaPay', () => {
  const ID = '3f1d1a0e-8c1a-4f55-9b0e-0c9f4f6a1b2c';
  const verify = (): ReturnType<typeof verifyPayment> => verifyPayment(ID, PaymentProvider.PAWAPAY);

  it('v1 (tableau) COMPLETED → payé, montant réellement déposé prioritaire', async () => {
    mockGet.mockResolvedValue({ data: [{ status: 'COMPLETED', requestedAmount: '5000', depositedAmount: '4900' }] });
    await expect(verify()).resolves.toEqual({ ok: true, status: 'COMPLETED', amount: 4900 });
    expect(mockGet.mock.calls[0][0]).toContain(`/deposits/${ID}`);
    expect(mockGet.mock.calls[0][1].headers.Authorization).toBe('Bearer pawa-token');
  });

  it('v2 ({ data }) COMPLETED → payé', async () => {
    mockGet.mockResolvedValue({ data: { status: 'FOUND', data: { status: 'completed', requestedAmount: '2500' } } });
    await expect(verify()).resolves.toEqual({ ok: true, status: 'COMPLETED', amount: 2500 });
  });

  it.each(['FAILED', 'ACCEPTED', 'SUBMITTED', 'REJECTED'])('statut %s → non payé', async (status) => {
    mockGet.mockResolvedValue({ data: [{ status, requestedAmount: '2500' }] });
    await expect(verify()).resolves.toMatchObject({ ok: false });
  });

  it('dépôt introuvable (tableau vide) → non payé', async () => {
    mockGet.mockResolvedValue({ data: [] });
    await expect(verify()).resolves.toMatchObject({ ok: false, status: '', amount: null });
  });

  it('l’identifiant est encodé dans l’URL (pas d’injection de chemin)', async () => {
    mockGet.mockResolvedValue({ data: [] });
    await verifyPayment('../admin?x=1', PaymentProvider.PAWAPAY);
    expect(mockGet.mock.calls[0][0]).toContain(encodeURIComponent('../admin?x=1'));
    expect(mockGet.mock.calls[0][0]).not.toContain('/../admin');
  });

  it('erreur réseau → NOT_VERIFIED ; jeton absent → lève', async () => {
    mockGet.mockRejectedValue(new Error('ECONNRESET'));
    await expect(verify()).resolves.toEqual(NOT_VERIFIED);

    pp.apiToken = undefined;
    await expect(verify()).rejects.toThrow('PawaPay incomplète');
  });
});

describe('DIRECT (mode B)', () => {
  it('jamais validé par vérification automatique : seul le commerçant valide', async () => {
    await expect(verifyPayment('DIRECT-1', PaymentProvider.DIRECT)).resolves.toEqual(NOT_VERIFIED);
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockGet).not.toHaveBeenCalled();
  });
});
