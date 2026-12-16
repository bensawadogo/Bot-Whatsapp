/**
 * Tests — reçus PDF (receipt.service.ts) : assemblage des données, envoi au
 * mieux (ne lève jamais), drapeau RECEIPT_PDF_ENABLED, lecture dashboard.
 */
import { getProductNamesByIds } from '../src/modules/catalog/catalog.service';
import * as orderService from '../src/modules/orders/order.service';
import { OrderStatus, PaymentMethod, type Order } from '../src/modules/orders/order.types';
import * as paymentService from '../src/modules/payments/payment.service';
import { PaymentProvider, PaymentStatus, type PaymentRecord } from '../src/modules/payments/payment.types';
import {
  buildReceiptPdf,
  getReceiptPdfForOrder,
  paymentMethodLabel,
  receiptFileName,
  sendReceiptPdf,
} from '../src/modules/payments/receipt.service';
import { logger } from '../src/config/logger';
import { messageSender } from '../src/shared/sender';

const mockConfig = { receipts: { pdfEnabled: true } };
// Getter : la fabrique s'exécute avant l'initialisation de mockConfig (hoisting).
jest.mock('../src/config/env', () => ({
  get config() {
    return mockConfig;
  },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/sender', () => ({ messageSender: { sendDocument: jest.fn() } }));
jest.mock('../src/shared/config.service', () => ({
  configService: {
    getConfig: jest.fn().mockResolvedValue({ businessName: 'Boutique Wendé', timezone: 'Africa/Ouagadougou' }),
  },
}));
jest.mock('../src/modules/catalog/catalog.service', () => ({ getProductNamesByIds: jest.fn() }));
jest.mock('../src/modules/orders/order.service', () => ({ getOrderById: jest.fn() }));
jest.mock('../src/modules/payments/payment.service', () => ({ findSuccessfulPaymentForOrder: jest.fn() }));

const names = getProductNamesByIds as jest.MockedFunction<typeof getProductNamesByIds>;
const os = orderService as jest.Mocked<typeof orderService>;
const ps = paymentService as jest.Mocked<typeof paymentService>;
const sender = messageSender as jest.Mocked<typeof messageSender>;

const ORDER_ID = '0123abcd-4567-89ef-0123-456789abcdef';

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    phoneNumber: '22670000000',
    items: [
      { productId: 'p-riz', quantity: 2, unitPrice: 4500 },
      { productId: 'p-retire', quantity: 1, unitPrice: 1500 },
    ],
    total: 10500,
    status: OrderStatus.PAID,
    paymentMethod: PaymentMethod.MOBILE_MONEY,
    address: 'Ouaga',
    createdAt: new Date('2026-12-15T14:00:00Z'),
    ...overrides,
  };
}

function makePayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: 'pay-1',
    orderId: ORDER_ID,
    provider: PaymentProvider.CINETPAY,
    transactionId: 'tx-cp-1',
    amount: 10500,
    currency: 'XOF',
    status: PaymentStatus.SUCCESS,
    ...overrides,
  };
}

beforeEach(() => {
  mockConfig.receipts.pdfEnabled = true;
  names.mockResolvedValue(new Map([['p-riz', 'Riz parfumé 5 kg']]));
  sender.sendDocument.mockResolvedValue(true);
});

describe('paymentMethodLabel / receiptFileName', () => {
  it('libellés par fournisseur ; le COD encaissé (DIRECT « COD-… ») = espèces', () => {
    expect(paymentMethodLabel(makePayment())).toBe('Mobile Money — CinetPay');
    expect(paymentMethodLabel(makePayment({ provider: PaymentProvider.PAWAPAY }))).toBe('Mobile Money — PawaPay');
    expect(paymentMethodLabel(makePayment({ provider: PaymentProvider.DIRECT, transactionId: 'DIRECT-x-1' }))).toBe(
      'Mobile Money — virement direct',
    );
    expect(paymentMethodLabel(makePayment({ provider: PaymentProvider.DIRECT, transactionId: 'COD-del-1' }))).toBe(
      'Espèces à la livraison',
    );
  });

  it('nom de fichier = référence courte ASCII', () => {
    expect(receiptFileName(ORDER_ID)).toBe('recu-0123abcd.pdf');
  });
});

describe('buildReceiptPdf', () => {
  it('résout les noms produits (inactifs compris) ; produit introuvable → « Article »', async () => {
    const pdf = await buildReceiptPdf(makeOrder(), makePayment(), new Date('2026-12-15T14:32:00Z'));
    const text = pdf.data.toString('latin1');
    expect(names).toHaveBeenCalledWith(['p-riz', 'p-retire']);
    expect(pdf.fileName).toBe('recu-0123abcd.pdf');
    expect(text).toContain('Boutique Wend\\351');
    expect(text).toContain('Riz parfum\\351 5 kg x 2');
    expect(text).toContain('(Article x 1 ');
    expect(text).toContain('10 500 FCFA');
    expect(text).toContain('tx-cp-1');
  });
});

describe('sendReceiptPdf — envoi au mieux', () => {
  it('envoie le PDF en document WhatsApp (base64 géré par le sender)', async () => {
    await expect(sendReceiptPdf(makeOrder(), makePayment())).resolves.toBe(true);
    expect(sender.sendDocument).toHaveBeenCalledWith('22670000000', {
      data: expect.any(Buffer),
      fileName: 'recu-0123abcd.pdf',
      mimetype: 'application/pdf',
      caption: '🧾 Reçu PDF — Commande #0123abcd',
    });
    const doc = sender.sendDocument.mock.calls[0]?.[1];
    expect(doc?.data.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  });

  it('RECEIPT_PDF_ENABLED=false → rien n’est généré ni envoyé', async () => {
    mockConfig.receipts.pdfEnabled = false;
    await expect(sendReceiptPdf(makeOrder(), makePayment())).resolves.toBe(false);
    expect(names).not.toHaveBeenCalled();
    expect(sender.sendDocument).not.toHaveBeenCalled();
  });

  it('échec d’envoi (Evolution en panne) → journalisé, ne lève pas', async () => {
    sender.sendDocument.mockRejectedValue(new Error('Evolution 503'));
    await expect(sendReceiptPdf(makeOrder(), makePayment())).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Evolution 503'));
  });

  it('échec de génération (catalogue illisible) → journalisé, ne lève pas', async () => {
    names.mockRejectedValue(new Error('DB down'));
    await expect(sendReceiptPdf(makeOrder(), makePayment())).resolves.toBe(false);
    expect(sender.sendDocument).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('DB down'));
  });

  it('bloqué par un garde-fou Meta (hors fenêtre 24 h) → false + avertissement', async () => {
    sender.sendDocument.mockResolvedValue(false);
    await expect(sendReceiptPdf(makeOrder(), makePayment())).resolves.toBe(false);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('garde-fou Meta'));
  });
});

describe('getReceiptPdfForOrder — dashboard', () => {
  it('commande introuvable → null', async () => {
    os.getOrderById.mockResolvedValue(null);
    await expect(getReceiptPdfForOrder('nope')).resolves.toBeNull();
    expect(ps.findSuccessfulPaymentForOrder).not.toHaveBeenCalled();
  });

  it.each([OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.CANCELLED])(
    'commande %s (non payée / remboursée) → null',
    async (status) => {
      os.getOrderById.mockResolvedValue(makeOrder({ status }));
      await expect(getReceiptPdfForOrder(ORDER_ID)).resolves.toBeNull();
      expect(ps.findSuccessfulPaymentForOrder).not.toHaveBeenCalled();
    },
  );

  it('commande PAID sans paiement SUCCESS → null', async () => {
    os.getOrderById.mockResolvedValue(makeOrder());
    ps.findSuccessfulPaymentForOrder.mockResolvedValue(null);
    await expect(getReceiptPdfForOrder(ORDER_ID)).resolves.toBeNull();
  });

  it('commande DELIVERED payée → PDF daté de l’encaissement (indépendant du drapeau d’envoi)', async () => {
    mockConfig.receipts.pdfEnabled = false;
    os.getOrderById.mockResolvedValue(makeOrder({ status: OrderStatus.DELIVERED }));
    ps.findSuccessfulPaymentForOrder.mockResolvedValue({
      ...makePayment({ provider: PaymentProvider.DIRECT, transactionId: 'COD-del-1' }),
      paidAt: new Date('2026-12-14T09:05:00Z'),
    });
    const receipt = await getReceiptPdfForOrder(ORDER_ID);
    expect(receipt?.fileName).toBe('recu-0123abcd.pdf');
    const text = receipt?.data.toString('latin1') ?? '';
    expect(text).toContain('14/12/2026 09:05 \\(Africa/Ouagadougou\\)');
    expect(text).toContain('Esp\\350ces \\340 la livraison');
  });
});
