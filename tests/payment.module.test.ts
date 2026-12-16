/**
 * Tests — PaymentModule (routage conversationnel AWAITING_PAYMENT + webhook).
 * Moque le service paiement, order.service, sender, session, notifier.
 *
 * Garde-fous AfriBot couverts ici :
 *  - verifyPayment() obligatoire avant PAID (statut ET montant du fournisseur) ;
 *  - un webhook rejoué ne produit jamais un second reçu (markSuccessIfPending) ;
 *  - jamais de PAID sur une commande CANCELLED (alerte commerçant à la place).
 */
import { PaymentModule } from '../src/modules/payments/payment.module';
import * as paymentService from '../src/modules/payments/payment.service';
import * as orderService from '../src/modules/orders/order.service';
import { notifyMerchant } from '../src/shared/merchant.notifier';
import { messageSender } from '../src/shared/sender';
import { sessionManager, ConversationStateEnum } from '../src/shared/session';
import { PaymentProvider, type PaymentRecord } from '../src/modules/payments/payment.types';
import { OrderStatus, type Order } from '../src/modules/orders/order.types';

jest.mock('../src/config/logger', () => {
  const stub = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };
  return { logger: stub, paymentsLogger: stub };
});
jest.mock('../src/modules/payments/payment.service', () => ({
  createCinetPayLink: jest.fn(),
  createFedaPayLink: jest.fn(),
  createPawaPayDeposit: jest.fn(),
  // false → repli sur CinetPay/FedaPay (ne tente pas PawaPay)
  isPawaPayEnabled: jest.fn(() => false),
  verifyPayment: jest.fn(),
  findPaymentByTransactionId: jest.fn(),
  markSuccessIfPending: jest.fn(),
  hasSuccessfulPayment: jest.fn(),
  failPendingForOrder: jest.fn(),
  redactId: jest.fn((id: string) => id),
}));
jest.mock('../src/modules/orders/order.service', () => ({
  getOrderById: jest.fn(),
  transitionOrderStatus: jest.fn(),
  cancelOrderAndRestock: jest.fn(),
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: jest.fn() },
}));
jest.mock('../src/shared/merchant.notifier', () => ({
  notifyMerchant: jest.fn(),
}));
jest.mock('../src/shared/config.service', () => ({
  configService: {
    getConfig: jest.fn().mockResolvedValue({ isConfigured: false, paymentMode: 'COD' }),
    getNotifyPhone: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../src/shared/session', () => ({
  sessionManager: {
    setState: jest.fn(),
    updateSession: jest.fn(),
    resetUnknownCount: jest.fn(),
    getSession: jest.fn().mockResolvedValue({ currentOrderId: undefined }),
  },
  ConversationStateEnum: {
    IDLE: 'IDLE',
    BROWSING_CATALOG: 'BROWSING_CATALOG',
    ORDERING: 'ORDERING',
    AWAITING_PAYMENT: 'AWAITING_PAYMENT',
    COMPLETED: 'COMPLETED',
    AGENT_ESCALATION: 'AGENT_ESCALATION',
  },
}));
jest.mock('../src/config/database', () => ({
  prisma: { payment: { findUnique: jest.fn() } },
}));

// Un fournisseur DISPONIBLE (CinetPay factice) est requis pour que
// initiatePayment choisisse un lien.
jest.mock('../src/config/env', () => ({
  config: {
    payment: {
      cinetpay: {
        siteId: 's1',
        apiKey: 'k',
        notifyUrl: 'https://x',
        currency: 'XOF',
        baseUrl: 'https://api.cinetpay.com/v2',
      },
      fedapay: { secretKey: undefined, publicKey: undefined, environment: 'sandbox' },
      direct: { waveNumber: '', orangeNumber: '', moovNumber: '' },
      pawapay: { apiToken: undefined, environment: 'sandbox', baseUrl: '' },
    },
    merchant: {
      id: 'admin',
      name: 'Test',
      phone: undefined,
      timezone: 'Africa/Dakar',
      openHour: undefined,
      closeHour: undefined,
    },
    server: { jwtSecret: 's', appUrl: 'https://t', logLevel: 'error', isProduction: false },
    evolution: { instanceName: 'inst', waBusinessTokenWebhook: 't' },
    redis: { url: 'redis://127.0.0.1:6379' },
  },
}));

const ps = paymentService as jest.Mocked<typeof paymentService>;
const os = orderService as jest.Mocked<typeof orderService>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const sm = sessionManager as jest.Mocked<typeof sessionManager>;
const notify = notifyMerchant as jest.MockedFunction<typeof notifyMerchant>;

const PHONE = '221771234567';
const ORDER_ID = '0123456789abcdef0123456789';

function makeSession(overrides: Record<string, unknown> = {}) {
  return {
    phoneNumber: PHONE,
    state: ConversationStateEnum.AWAITING_PAYMENT,
    lastActivity: Date.now(),
    ...overrides,
  };
}

function makeOrder(overrides: Partial<Order> = {}): Order {
  return {
    id: ORDER_ID,
    phoneNumber: PHONE,
    items: [],
    total: 1500,
    status: OrderStatus.PENDING,
    paymentMethod: 'MOBILE_MONEY',
    address: 'Dakar',
    createdAt: new Date('2026-11-10T10:00:00Z'),
    ...overrides,
  } as unknown as Order;
}

function makePayment(overrides: Partial<PaymentRecord> = {}): PaymentRecord {
  return {
    id: 'pay-1',
    orderId: ORDER_ID,
    provider: PaymentProvider.CINETPAY,
    transactionId: 'tx-cp-1',
    amount: 1500,
    currency: 'XOF',
    status: 'PENDING',
    ...overrides,
  } as unknown as PaymentRecord;
}

const CINETPAY_PAYLOAD = { cpm_trans_id: 'tx-cp-1', cpm_site_id: 's1', cpm_trans_status: 'ACCEPTED', cpm_amount: '9999' };

beforeEach(() => {
  jest.clearAllMocks();
  ps.hasSuccessfulPayment.mockResolvedValue(false);
  ps.failPendingForOrder.mockResolvedValue(undefined as never);
});

describe('PaymentModule.handle — routage AWAITING_PAYMENT', () => {
  let module: PaymentModule;
  beforeEach(() => {
    module = new PaymentModule();
  });

  it('relance le paiement sur "relancer" (ancien PENDING invalidé, nouveau lien envoyé)', async () => {
    os.getOrderById.mockResolvedValue(makeOrder());
    ps.createCinetPayLink.mockResolvedValue({ paymentUrl: 'https://pay.example', transactionId: 'tx-1' });

    await module.handle(PHONE, 'relancer', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(ps.failPendingForOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(ps.createCinetPayLink).toHaveBeenCalled();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('https://pay.example'));
  });

  it('refuse de relancer si la commande n’est plus PENDING (annulée)', async () => {
    os.getOrderById.mockResolvedValue(makeOrder({ status: OrderStatus.CANCELLED }));

    await module.handle(PHONE, 'relancer', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(ps.createCinetPayLink).not.toHaveBeenCalled();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('plus en attente'));
  });

  it('refuse de relancer si la commande est déjà payée (pas de double paiement)', async () => {
    os.getOrderById.mockResolvedValue(makeOrder());
    ps.hasSuccessfulPayment.mockResolvedValue(true);

    await module.handle(PHONE, 'relancer', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(ps.createCinetPayLink).not.toHaveBeenCalled();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('déjà payée'));
  });

  it('annule la commande (stock restauré) + retour IDLE sur "annuler"', async () => {
    os.cancelOrderAndRestock.mockResolvedValue(true);

    await module.handle(PHONE, 'annuler', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(os.cancelOrderAndRestock).toHaveBeenCalledWith(ORDER_ID);
    expect(ps.failPendingForOrder).toHaveBeenCalledWith(ORDER_ID);
    expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.IDLE);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('annulée'));
  });

  it('n’annule pas une commande déjà payée/traitée et le dit au client', async () => {
    os.cancelOrderAndRestock.mockResolvedValue(false);

    await module.handle(PHONE, 'annuler', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(ps.failPendingForOrder).not.toHaveBeenCalled();
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('ne peut plus être annulée'));
  });

  it('affiche l’aide sur message non reconnu', async () => {
    await module.handle(PHONE, 'blabla', makeSession({ currentOrderId: ORDER_ID }) as never);

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('« relancer »'));
    expect(ps.createCinetPayLink).not.toHaveBeenCalled();
  });

  it('propose de recommencer si pas de commande en cours', async () => {
    await module.handle(PHONE, 'relancer', makeSession({ currentOrderId: '' }) as never);

    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Session expirée'));
  });
});

describe('PaymentModule.handleWebhook', () => {
  let module: PaymentModule;
  beforeEach(() => {
    module = new PaymentModule();
  });

  it('ignore un payload dont le fournisseur est introuvable', async () => {
    await module.handleWebhook({ unexpected: 'data' });

    expect(ps.findPaymentByTransactionId).not.toHaveBeenCalled();
    expect(ps.verifyPayment).not.toHaveBeenCalled();
  });

  it('ignore une transaction inconnue en base (aucune vérification, aucun effet)', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(null);

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.verifyPayment).not.toHaveBeenCalled();
    expect(os.transitionOrderStatus).not.toHaveBeenCalled();
  });

  it('ignore une transaction rattachée à un AUTRE fournisseur', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment({ provider: PaymentProvider.FEDAPAY }));

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.verifyPayment).not.toHaveBeenCalled();
  });

  it('CinetPay ACCEPTED : re-vérifie → SUCCESS atomique → commande PAID → reçu + COMPLETED', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment());
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: 1500 });
    ps.markSuccessIfPending.mockResolvedValue(true);
    os.transitionOrderStatus.mockResolvedValue(true);
    os.getOrderById.mockResolvedValue(makeOrder({ status: OrderStatus.PAID }));

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.verifyPayment).toHaveBeenCalledWith('tx-cp-1', PaymentProvider.CINETPAY);
    expect(ps.markSuccessIfPending).toHaveBeenCalledWith('tx-cp-1');
    expect(os.transitionOrderStatus).toHaveBeenCalledWith(ORDER_ID, OrderStatus.PAID, [
      OrderStatus.PENDING,
      OrderStatus.CONFIRMED,
    ]);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, expect.stringContaining('Paiement confirmé'), {
      smsFallback: 'PAYMENT_CONFIRMATION',
    });
    expect(sm.setState).toHaveBeenCalledWith(PHONE, ConversationStateEnum.COMPLETED);
  });

  it('FedaPay approved : identifie la transaction et la re-vérifie chez FedaPay', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(
      makePayment({ provider: PaymentProvider.FEDAPAY, transactionId: '42' }),
    );
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'approved', amount: 1500 });
    ps.markSuccessIfPending.mockResolvedValue(true);
    os.transitionOrderStatus.mockResolvedValue(true);
    os.getOrderById.mockResolvedValue(makeOrder({ status: OrderStatus.PAID }));

    await module.handleWebhook({
      name: 'Transaction approved',
      event: 'transaction.approved',
      data: { id: 42, status: 'approved' },
    });

    expect(ps.verifyPayment).toHaveBeenCalledWith('42', PaymentProvider.FEDAPAY);
    expect(os.transitionOrderStatus).toHaveBeenCalled();
  });

  it('n’applique PAS le webhook si le fournisseur ne confirme pas (anti-fraude)', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment());
    ps.verifyPayment.mockResolvedValue({ ok: false, status: 'PENDING', amount: null });

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.markSuccessIfPending).not.toHaveBeenCalled();
    expect(os.transitionOrderStatus).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('refuse si le MONTANT confirmé par le fournisseur ≠ montant attendu (le montant du webhook est ignoré)', async () => {
    // Le webhook annonce 9999, le fournisseur confirme 100 : on compare au montant en base (1500).
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment({ amount: 1500 }));
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: 100 });

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.markSuccessIfPending).not.toHaveBeenCalled();
    expect(os.transitionOrderStatus).not.toHaveBeenCalled();
  });

  it('refuse si le fournisseur ne renvoie aucun montant (amount=null)', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment());
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: null });

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.markSuccessIfPending).not.toHaveBeenCalled();
  });

  it('ignore une seconde livraison (déjà SUCCESS) — ne re-vérifie pas et ne renvoie pas le reçu', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment({ status: 'SUCCESS' } as never));

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(ps.verifyPayment).not.toHaveBeenCalled();
    expect(os.transitionOrderStatus).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('deux webhooks simultanés : le perdant du compare-and-set n’envoie aucun reçu', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment());
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: 1500 });
    ps.markSuccessIfPending.mockResolvedValue(false); // l'autre requête a gagné

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(os.transitionOrderStatus).not.toHaveBeenCalled();
    expect(sender.sendText).not.toHaveBeenCalled();
  });

  it('paiement reçu sur une commande ANNULÉE : jamais PAID, pas de reçu, alerte commerçant', async () => {
    ps.findPaymentByTransactionId.mockResolvedValue(makePayment());
    ps.verifyPayment.mockResolvedValue({ ok: true, status: 'ACCEPTED', amount: 1500 });
    ps.markSuccessIfPending.mockResolvedValue(true);
    os.transitionOrderStatus.mockResolvedValue(false); // CANCELLED → PAID interdit
    os.getOrderById.mockResolvedValue(makeOrder({ status: OrderStatus.CANCELLED }));

    await module.handleWebhook(CINETPAY_PAYLOAD);

    expect(sender.sendText).not.toHaveBeenCalled();
    expect(sm.setState).not.toHaveBeenCalled();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('Remboursement manuel requis'), { force: true });
  });
});
