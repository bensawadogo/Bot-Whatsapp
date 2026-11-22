/**
 * Création des paiements chez les fournisseurs (payment.providers.ts).
 * Un paiement n'est persisté QUE si le fournisseur a accepté la demande.
 */
const mockPost = jest.fn();
const mockCreate = jest.fn();
const mockPaymentCreate = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: { post: (...a: unknown[]): unknown => mockPost(...a) },
}));
jest.mock('fedapay', () => ({
  FedaPay: { setApiKey: jest.fn(), setEnvironment: jest.fn() },
  Transaction: { create: (...a: unknown[]): unknown => mockCreate(...a) },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: { payment: { create: (...a: unknown[]): unknown => mockPaymentCreate(...a) } },
}));

import { config } from '../src/config/env';
import {
  createCinetPayLink,
  createFedaPayLink,
  createPawaPayDeposit,
  isPawaPayEnabled,
} from '../src/modules/payments/payment.providers';
import { OrderStatus, PaymentMethod, type Order } from '../src/modules/orders/order.types';

const cp = config.payment.cinetpay as { siteId?: string | undefined; apiKey?: string | undefined; notifyUrl?: string | undefined };
const fp = config.payment.fedapay as { secretKey?: string | undefined; environment: string };
const pp = config.payment.pawapay as { apiToken?: string | undefined };
const saved = { ...cp, fpKey: fp.secretKey, fpEnv: fp.environment, ppToken: pp.apiToken };

const ORDER: Order = {
  id: 'abcd1234-0000-4000-8000-000000000001',
  phoneNumber: '+221 77 123 45 67',
  items: [],
  total: 5000,
  status: OrderStatus.PENDING,
  paymentMethod: PaymentMethod.MOBILE_MONEY,
  address: 'Dakar',
  createdAt: new Date(),
};

beforeEach(() => {
  mockPost.mockReset();
  mockCreate.mockReset();
  mockPaymentCreate.mockReset().mockImplementation(async ({ data }: { data: Record<string, unknown> }) => ({ id: 'p', ...data }));
  cp.siteId = 'site-1';
  cp.apiKey = 'key-1';
  cp.notifyUrl = 'https://afribot.test/webhook/payment';
  fp.secretKey = 'sk_test';
  fp.environment = 'sandbox';
  pp.apiToken = 'pawa-token';
});

afterAll(() => {
  Object.assign(cp, { siteId: saved.siteId, apiKey: saved.apiKey, notifyUrl: saved.notifyUrl });
  fp.secretKey = saved.fpKey;
  fp.environment = saved.fpEnv;
  pp.apiToken = saved.ppToken;
});

describe('CinetPay', () => {
  it('le montant envoyé est celui de la commande ; le paiement est persisté PENDING', async () => {
    mockPost.mockResolvedValue({ data: { code: '00', message: 'OK', data: { payment_url: 'https://pay/x', payment_token: 't' } } });

    const link = await createCinetPayLink(ORDER);

    expect(link.paymentUrl).toBe('https://pay/x');
    const body = mockPost.mock.calls[0][1] as Record<string, unknown>;
    expect(body).toMatchObject({ amount: 5000, site_id: 'site-1', notify_url: 'https://afribot.test/webhook/payment' });
    expect(mockPaymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ orderId: ORDER.id, status: 'PENDING', provider: 'CINETPAY', amount: 5000, transactionId: link.transactionId }),
    });
  });

  it('refus du fournisseur (code ≠ 00) → erreur, AUCUN paiement persisté', async () => {
    mockPost.mockResolvedValue({ data: { code: '-1', message: 'INVALID_PARAMS' } });
    await expect(createCinetPayLink(ORDER)).rejects.toThrow('création refusée (-1');
    expect(mockPaymentCreate).not.toHaveBeenCalled();
  });

  it('erreur réseau propagée, rien de persisté', async () => {
    mockPost.mockRejectedValue(new Error('ETIMEDOUT'));
    await expect(createCinetPayLink(ORDER)).rejects.toThrow('ETIMEDOUT');
    expect(mockPaymentCreate).not.toHaveBeenCalled();
  });

  it.each(['siteId', 'apiKey', 'notifyUrl'] as const)('configuration sans %s → erreur explicite avant tout appel', async (field) => {
    cp[field] = undefined;
    await expect(createCinetPayLink(ORDER)).rejects.toThrow('Configuration CinetPay incomplète');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('deux liens pour la même commande ont des identifiants de transaction distincts', async () => {
    mockPost.mockResolvedValue({ data: { code: '00', message: 'OK', data: { payment_url: 'u', payment_token: 't' } } });
    const a = await createCinetPayLink(ORDER);
    const b = await createCinetPayLink(ORDER);
    expect(a.transactionId).not.toBe(b.transactionId);
  });
});

describe('FedaPay', () => {
  const tx = (token: unknown): { id: number; generateToken: jest.Mock } => ({
    id: 77,
    generateToken: jest.fn().mockResolvedValue({ token }),
  });

  it('URL sandbox vs live selon l’environnement', async () => {
    mockCreate.mockResolvedValue(tx('tok'));
    await expect(createFedaPayLink(ORDER)).resolves.toMatchObject({ paymentUrl: 'https://sandbox.fedapay.com/p/checkout/tok', transactionId: '77' });

    fp.environment = 'live';
    mockCreate.mockResolvedValue(tx('tok'));
    await expect(createFedaPayLink(ORDER)).resolves.toMatchObject({ paymentUrl: 'https://fedapay.com/p/checkout/tok' });
  });

  it('jeton absent de la réponse → erreur, rien de persisté', async () => {
    mockCreate.mockResolvedValue(tx(''));
    await expect(createFedaPayLink(ORDER)).rejects.toThrow('token de paiement introuvable');
    expect(mockPaymentCreate).not.toHaveBeenCalled();
  });

  it('clé secrète absente → erreur avant tout appel', async () => {
    fp.secretKey = undefined;
    await expect(createFedaPayLink(ORDER)).rejects.toThrow('FEDAPAY_SECRET_KEY');
    expect(mockCreate).not.toHaveBeenCalled();
  });

  it('montant et devise XOF transmis au SDK, paiement PENDING persisté', async () => {
    mockCreate.mockResolvedValue(tx('tok'));
    await createFedaPayLink(ORDER);
    expect(mockCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 5000, currency: 'XOF' }));
    expect(mockPaymentCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ provider: 'FEDAPAY', status: 'PENDING', transactionId: '77' }) });
  });
});

describe('PawaPay (MODE C)', () => {
  const accepted = (extra: Record<string, unknown> = {}): { data: Record<string, unknown> } => ({
    data: { status: 'ACCEPTED', ...extra },
  });

  it('isPawaPayEnabled : suit la présence du jeton', () => {
    expect(isPawaPayEnabled()).toBe(true);
    pp.apiToken = undefined;
    expect(isPawaPayEnabled()).toBe(false);
  });

  it('sans jeton → erreur (repli MODE B côté appelant), aucun appel', async () => {
    pp.apiToken = undefined;
    await expect(createPawaPayDeposit(ORDER)).rejects.toThrow('PAWAPAY_API_TOKEN manquant');
    expect(mockPost).not.toHaveBeenCalled();
  });

  it('payload : montant en chaîne entière, numéro sans « + » ni espaces, depositId UUID', async () => {
    mockPost.mockResolvedValue(accepted());

    const { depositId } = await createPawaPayDeposit({ ...ORDER, total: 5000.4 });

    const body = mockPost.mock.calls[0][1] as { depositId: string; amount: string; currency: string; payer: { accountNo: string } };
    expect(body.amount).toBe('5000');
    expect(body.currency).toBe('XOF');
    expect(body.payer.accountNo).toBe('221771234567');
    expect(body.depositId).toBe(depositId);
    expect(depositId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(mockPost.mock.calls[0][2].headers.Authorization).toBe('Bearer pawa-token');
  });

  it('REJECTED → erreur, AUCUN paiement persisté', async () => {
    mockPost.mockResolvedValue({ data: { status: 'REJECTED' } });
    await expect(createPawaPayDeposit(ORDER)).rejects.toThrow('dépôt refusé');
    expect(mockPaymentCreate).not.toHaveBeenCalled();
  });

  it('instructions : code USSD > lien > demande envoyée sur le téléphone', async () => {
    mockPost.mockResolvedValueOnce(accepted({ ussd: '*144*1#', paymentLink: 'https://l' }));
    await expect(createPawaPayDeposit(ORDER)).resolves.toMatchObject({ instructions: expect.stringContaining('*144*1#') });

    mockPost.mockResolvedValueOnce(accepted({ paymentLink: 'https://pawa.link/abc' }));
    await expect(createPawaPayDeposit(ORDER)).resolves.toMatchObject({ instructions: expect.stringContaining('https://pawa.link/abc') });

    mockPost.mockResolvedValueOnce(accepted());
    await expect(createPawaPayDeposit(ORDER)).resolves.toMatchObject({ instructions: expect.stringContaining('envoyée sur votre téléphone') });
  });

  it('le paiement persisté porte le depositId comme identifiant de transaction', async () => {
    mockPost.mockResolvedValue(accepted());
    const { depositId } = await createPawaPayDeposit(ORDER);
    expect(mockPaymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ provider: 'PAWAPAY', transactionId: depositId, status: 'PENDING', amount: 5000 }),
    });
  });
});
