/**
 * Tests — webhook paiement confirmé : reçu TEXTE + reçu PDF (document).
 *
 * Le vrai receipt.service est utilisé (génération PDF réelle) ; seuls les
 * accès externes (fournisseur, base, Evolution) sont mockés. Garde-fou clé :
 * un échec du PDF ne casse JAMAIS la confirmation du paiement.
 */
import { getProductNamesByIds } from '../src/modules/catalog/catalog.service';
import * as orderService from '../src/modules/orders/order.service';
import { OrderStatus, PaymentMethod, type Order } from '../src/modules/orders/order.types';
import * as paymentService from '../src/modules/payments/payment.service';
import { PaymentProvider, PaymentStatus, type PaymentRecord } from '../src/modules/payments/payment.types';
import { handleWebhook } from '../src/modules/payments/payment.webhook.handler';
import { notifyMerchant } from '../src/shared/merchant.notifier';
import { messageSender } from '../src/shared/sender';
import { ConversationStateEnum, sessionManager } from '../src/shared/session';

const mockConfig = {
  payment: { cinetpay: { siteId: 's1' } },
  receipts: { pdfEnabled: true },
};
jest.mock('../src/config/env', () => ({
  get config() {
    return mockConfig;
  },
}));
jest.mock('../src/config/logger', () => {
  const stub = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { logger: stub, paymentsLogger: stub };
});
jest.mock('../src/modules/payments/payment.service', () => ({
  findPaymentByTransactionId: jest.fn(),
  verifyPayment: jest.fn(),
  markSuccessIfPending: jest.fn(),
  redactId: jest.fn((id: string) => id),
}));
jest.mock('../src/modules/orders/order.service', () => ({
  getOrderById: jest.fn(),
  transitionOrderStatus: jest.fn(),
}));
jest.mock('../src/modules/catalog/catalog.service', () => ({ getProductNamesByIds: jest.fn() }));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: jest.fn(), sendDocument: jest.fn() },
}));
jest.mock('../src/shared/merchant.notifier', () => ({ notifyMerchant: jest.fn() }));
jest.mock('../src/shared/config.service', () => ({
  configService: {
    getConfig: jest.fn().mockResolvedValue({ businessName: 'Boutique Test', timezone: 'Africa/Dakar' }),
  },
}));
jest.mock('../src/shared/session', () => ({
  sessionManager: { setState: jest.fn() },
  ConversationStateEnum: { COMPLETED: 'COMPLETED' },
}));

const ps = paymentService as jest.Mocked<typeof paymentService>;
const os = orderService as jest.Mocked<typeof orderService>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const names = getProductNamesByIds as jest.MockedFunction<typeof getProductNamesByIds>;

const PHONE = '221771234567';
const ORDER_ID = 'abcdef0123456789';
const PAYLOAD = { cpm_trans_id: 'tx-cp-1', cpm_site_id: 's1', cpm_trans_status: 'ACCEPTED' };

const payment: PaymentRecord = {
  id: 'pay-1',
  orderId: ORDER_ID,
  provider: PaymentProvider.CINETPAY,
  transactionId: 'tx-cp-1',
  amount: 3000,
  currency: 'XOF',
  status: PaymentStatus.PENDING,
};

const paidOrder: Order = {
  id: ORDER_ID,
  phoneNumber: PHONE,
  items: [{ productId: 'p1', quantity: 2, unitPrice: 1500 }],
  total: 3000,
  status: OrderStatus.PAID,
  paymentMethod: PaymentMethod.MOBILE_MONEY,
  address: 'Dakar',
  createdAt: new Date('2026-12-15T10:00:00Z'),
};

beforeEach(() => {
  mockConfig.receipts.pdfEnabled = true;
  ps.findPaymentByTransactionId.mockResolvedValue(payment);
  ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: 3000 });
  ps.markSuccessIfPending.mockResolvedValue(true);
  os.transitionOrderStatus.mockResolvedValue(true);
  os.getOrderById.mockResolvedValue(paidOrder);
  names.mockResolvedValue(new Map([['p1', 'Riz 5 kg']]));
  sender.sendText.mockResolvedValue(undefined);
  sender.sendDocument.mockResolvedValue(true);
});

describe('handleWebhook — reçu texte + reçu PDF', () => {
  it('paiement confirmé : reçu texte (inchangé) PUIS reçu PDF en document', async () => {
    await handleWebhook(PAYLOAD);

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('🧾 Reçu — Commande #abcdef01'));
    expect(sender.sendDocument).toHaveBeenCalledTimes(1);
    const [to, doc] = sender.sendDocument.mock.calls[0] ?? [];
    expect(to).toBe(PHONE);
    expect(doc?.fileName).toBe('recu-abcdef01.pdf');
    expect(doc?.mimetype).toBe('application/pdf');
    const pdf = doc?.data.toString('latin1') ?? '';
    expect(pdf.startsWith('%PDF-')).toBe(true);
    expect(pdf).toContain('#abcdef01');
    expect(pdf).toContain('3 000 FCFA');
    expect(pdf).toContain('tx-cp-1');
    // Le texte part avant le document (lisible tout de suite en 2G).
    expect(sender.sendText.mock.invocationCallOrder[0]).toBeLessThan(
      sender.sendDocument.mock.invocationCallOrder[0] ?? 0,
    );
    expect(notifyMerchant).toHaveBeenCalledWith(expect.stringContaining('Paiement reçu'));
    expect(sessionManager.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.COMPLETED);
  });

  it('échec d’envoi du PDF : le webhook aboutit quand même (texte, commerçant, état COMPLETED)', async () => {
    sender.sendDocument.mockRejectedValue(new Error('Evolution 500'));

    await expect(handleWebhook(PAYLOAD)).resolves.toBeUndefined();

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Paiement confirmé'));
    expect(notifyMerchant).toHaveBeenCalledWith(expect.stringContaining('Paiement reçu'));
    expect(sessionManager.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.COMPLETED);
  });

  it('échec de génération du PDF (catalogue illisible) : confirmation intacte, aucun document', async () => {
    names.mockRejectedValue(new Error('DB down'));

    await expect(handleWebhook(PAYLOAD)).resolves.toBeUndefined();

    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(sender.sendDocument).not.toHaveBeenCalled();
    expect(sessionManager.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.COMPLETED);
  });

  it('RECEIPT_PDF_ENABLED=false : reçu texte seul', async () => {
    mockConfig.receipts.pdfEnabled = false;

    await handleWebhook(PAYLOAD);

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Paiement confirmé'));
    expect(sender.sendDocument).not.toHaveBeenCalled();
  });

  it('webhook rejoué (compare-and-set perdu) : ni reçu texte ni PDF', async () => {
    ps.markSuccessIfPending.mockResolvedValue(false);

    await handleWebhook(PAYLOAD);

    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sender.sendDocument).not.toHaveBeenCalled();
  });

  it('commande non passée PAID (annulée) : aucun reçu PDF', async () => {
    os.transitionOrderStatus.mockResolvedValue(false);
    os.getOrderById.mockResolvedValue({ ...paidOrder, status: OrderStatus.CANCELLED });

    await handleWebhook(PAYLOAD);

    expect(sender.sendDocument).not.toHaveBeenCalled();
    expect(notifyMerchant).toHaveBeenCalledWith(expect.stringContaining('Remboursement manuel requis'), {
      force: true,
    });
  });
});
