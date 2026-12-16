/**
 * Parcours d'achat complet (OrderModule) : quantité → panier → adresse →
 * mode de paiement → création de commande. Session en mémoire (même
 * sémantique `{ ...session, ...data }` que Redis), services mockés.
 */
type Session = Record<string, unknown> & { phoneNumber: string; state: string };

const mockSessions = new Map<string, Session>();
const mockSend = jest.fn();
const mockGetProduct = jest.fn();
const mockCreateOrder = jest.fn();
const mockUpdateOrderStatus = jest.fn();
const mockCancelAndRestock = jest.fn();
const mockGetOrderById = jest.fn();
const mockTrackConversion = jest.fn();
const mockGetConfig = jest.fn();
const mockGetNotifyPhone = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: (...a: unknown[]): unknown => mockSend(...a) },
}));
jest.mock('../src/shared/session', () => {
  const get = (phone: string): Session => {
    let s = mockSessions.get(phone);
    if (!s) {
      s = { phoneNumber: phone, state: 'IDLE' };
      mockSessions.set(phone, s);
    }
    return s;
  };
  return {
    ConversationStateEnum: {
      IDLE: 'IDLE',
      BROWSING_CATALOG: 'BROWSING_CATALOG',
      ORDERING: 'ORDERING',
      AWAITING_PAYMENT: 'AWAITING_PAYMENT',
      COMPLETED: 'COMPLETED',
    },
    sessionManager: {
      getSession: async (phone: string): Promise<Session> => ({ ...get(phone) }),
      updateSession: async (phone: string, data: Record<string, unknown>): Promise<void> => {
        mockSessions.set(phone, { ...get(phone), ...data, phoneNumber: phone });
      },
      setState: async (phone: string, state: string): Promise<void> => {
        mockSessions.set(phone, { ...get(phone), state });
      },
    },
  };
});
jest.mock('../src/modules/catalog/catalog.service', () => ({
  getProductById: (...a: unknown[]): unknown => mockGetProduct(...a),
}));
jest.mock('../src/modules/orders/order.service', () => ({
  InsufficientStockError: class InsufficientStockError extends Error {
    constructor(productName: string, requested: number, available: number) {
      super(`Stock insuffisant pour ${productName} : ${requested} demandé(s), ${available} disponible(s)`);
    }
  },
  createOrder: (...a: unknown[]): unknown => mockCreateOrder(...a),
  updateOrderStatus: (...a: unknown[]): unknown => mockUpdateOrderStatus(...a),
  cancelOrderAndRestock: (...a: unknown[]): unknown => mockCancelAndRestock(...a),
  getOrderById: (...a: unknown[]): unknown => mockGetOrderById(...a),
}));
jest.mock('../src/modules/campaigns/campaign.service', () => ({
  trackCampaignConversion: (...a: unknown[]): unknown => mockTrackConversion(...a),
}));
jest.mock('../src/shared/config.service', () => ({
  configService: {
    getConfig: (...a: unknown[]): unknown => mockGetConfig(...a),
    getNotifyPhone: (...a: unknown[]): unknown => mockGetNotifyPhone(...a),
  },
}));
jest.mock('../src/modules/payments/payment.module', () => ({ PaymentModule: class {} }));

import { OrderModule } from '../src/modules/orders/order.module';
import { InsufficientStockError } from '../src/modules/orders/order.service';
import { OrderFlowState } from '../src/modules/orders/order.types';

const PHONE = '2250700000001';
const MERCHANT = '2250799999999';
const ORDER_ID = 'a1b2c3d4-0000-4000-8000-000000000001';

const initiatePayment = jest.fn();
const module_ = new OrderModule({ initiatePayment });

const session = (): Session => mockSessions.get(PHONE) as Session;
const say = async (text: string): Promise<void> => {
  await module_.handle(PHONE, text, session() as never);
};
const sentTo = (phone: string): string[] =>
  mockSend.mock.calls.filter((c) => c[0] === phone).map((c) => String(c[1]));
const lastToClient = (): string => sentTo(PHONE).at(-1) ?? '';

function startSelectQuantity(productId = 'p1'): void {
  mockSessions.set(PHONE, {
    phoneNumber: PHONE,
    state: 'ORDERING',
    orderFlow: OrderFlowState.SELECT_QUANTITY,
    pendingProductId: productId,
  });
}

beforeEach(() => {
  mockSessions.clear();
  mockSend.mockReset().mockResolvedValue(undefined);
  mockGetProduct.mockReset().mockResolvedValue({ id: 'p1', name: 'Riz 5kg', price: 2500, stock: 10 });
  mockCreateOrder.mockReset().mockResolvedValue({ id: ORDER_ID, total: 5000, paymentMethod: 'COD' });
  mockUpdateOrderStatus.mockReset().mockResolvedValue(undefined);
  mockCancelAndRestock.mockReset().mockResolvedValue(true);
  mockGetOrderById.mockReset();
  mockTrackConversion.mockReset().mockResolvedValue(undefined);
  mockGetConfig.mockReset().mockResolvedValue({ notifyMerchantOrders: true });
  mockGetNotifyPhone.mockReset().mockResolvedValue(MERCHANT);
  initiatePayment.mockReset().mockResolvedValue(undefined);
});

describe('quantité → panier', () => {
  it.each(['0', '-1', '2.5', 'deux', '100', ''])('refuse la quantité invalide %p', async (qty) => {
    startSelectQuantity();
    await say(qty);
    expect(lastToClient()).toContain('nombre entre 1 et 99');
    expect(session().cart).toBeUndefined();
  });

  it('ajoute la ligne au panier avec le prix courant et affiche le total', async () => {
    startSelectQuantity();
    await say('2');
    expect(session().orderFlow).toBe(OrderFlowState.CART_REVIEW);
    expect(session().cart).toEqual([{ productId: 'p1', name: 'Riz 5kg', quantity: 2, unitPrice: 2500 }]);
    expect(lastToClient()).toContain('Riz 5kg x2');
  });

  it('fusionne la quantité si le produit est déjà dans le panier', async () => {
    startSelectQuantity();
    await say('2');
    mockSessions.set(PHONE, { ...session(), orderFlow: OrderFlowState.SELECT_QUANTITY, pendingProductId: 'p1' });
    await say('3');
    expect((session().cart as { quantity: number }[])).toHaveLength(1);
    expect((session().cart as { quantity: number }[])[0].quantity).toBe(5);
  });

  it('stock insuffisant : flow réinitialisé, rien ajouté', async () => {
    mockGetProduct.mockResolvedValue({ id: 'p1', name: 'Riz 5kg', price: 2500, stock: 1 });
    startSelectQuantity();
    await say('2');
    expect(lastToClient()).toContain('plus disponible');
    expect(session().orderFlow).toBeUndefined();
    expect(session().cart).toBeUndefined();
  });

  it('produit mis en attente disparu de la session : message de session expirée', async () => {
    mockSessions.set(PHONE, { phoneNumber: PHONE, state: 'ORDERING', orderFlow: OrderFlowState.SELECT_QUANTITY });
    await say('2');
    expect(lastToClient()).toContain('Session expirée');
  });
});

describe('revue du panier', () => {
  const cartSession = (): void => {
    mockSessions.set(PHONE, {
      phoneNumber: PHONE,
      state: 'ORDERING',
      orderFlow: OrderFlowState.CART_REVIEW,
      cart: [
        { productId: 'p1', name: 'Riz 5kg', quantity: 2, unitPrice: 2500 },
        { productId: 'p2', name: 'Huile 1L', quantity: 1, unitPrice: 1200 },
      ],
    });
  };

  it('« modifier 2 3 » change la quantité et re-vérifie le stock', async () => {
    cartSession();
    mockGetProduct.mockResolvedValue({ id: 'p2', name: 'Huile 1L', price: 1300, stock: 5 });
    await say('modifier 2 3');
    const cart = session().cart as { quantity: number; unitPrice: number }[];
    expect(cart[1]).toMatchObject({ quantity: 3, unitPrice: 1300 }); // prix courant réaligné
  });

  it('« modifier » au-delà du stock : refusé, panier inchangé', async () => {
    cartSession();
    mockGetProduct.mockResolvedValue({ id: 'p2', name: 'Huile 1L', price: 1200, stock: 2 });
    await say('modifier 2 9');
    expect(lastToClient()).toContain('pas disponible');
    expect((session().cart as { quantity: number }[])[1].quantity).toBe(1);
  });

  it('« modifier 9 1 » (ligne inexistante) : aide de format', async () => {
    cartSession();
    await say('modifier 9 1');
    expect(lastToClient()).toContain('Format');
  });

  it('« retirer 1 » supprime la première ligne', async () => {
    cartSession();
    await say('retirer 1');
    expect((session().cart as { productId: string }[]).map((c) => c.productId)).toEqual(['p2']);
  });

  it('« vider » efface le panier', async () => {
    cartSession();
    await say('vider');
    expect(session().cart).toEqual([]);
  });

  it('« ajouter » retourne au catalogue en gardant le panier', async () => {
    cartSession();
    await say('ajouter');
    expect(session().state).toBe('BROWSING_CATALOG');
    expect(session().cart).toHaveLength(2);
  });

  it('« commander » avec un panier vide : refusé', async () => {
    mockSessions.set(PHONE, { phoneNumber: PHONE, state: 'ORDERING', orderFlow: OrderFlowState.CART_REVIEW, cart: [] });
    await say('commander');
    expect(lastToClient()).toContain('panier est vide');
    expect(session().orderFlow).toBe(OrderFlowState.CART_REVIEW);
  });

  it('« commander » passe à la saisie de l’adresse', async () => {
    cartSession();
    await say('commander');
    expect(session().orderFlow).toBe(OrderFlowState.CONFIRM_ADDRESS);
    expect(lastToClient()).toContain('adresse');
  });
});

describe('adresse → récapitulatif', () => {
  const addressSession = (): void => {
    mockSessions.set(PHONE, {
      phoneNumber: PHONE,
      state: 'ORDERING',
      orderFlow: OrderFlowState.CONFIRM_ADDRESS,
      cart: [{ productId: 'p1', name: 'Riz 5kg', quantity: 2, unitPrice: 2500 }],
    });
  };

  it('adresse trop courte : redemandée', async () => {
    addressSession();
    await say('abc');
    expect(lastToClient()).toContain('trop courte');
    expect(session().orderFlow).toBe(OrderFlowState.CONFIRM_ADDRESS);
  });

  it('adresse valide : récapitulatif avec total et choix du paiement', async () => {
    addressSession();
    await say('  Médina, Dakar, près du marché ');
    expect(session()).toMatchObject({ orderFlow: OrderFlowState.CONFIRM_ORDER, orderAddress: 'Médina, Dakar, près du marché' });
    expect(lastToClient()).toContain('Médina, Dakar, près du marché');
    expect(lastToClient()).toContain('1. À la livraison');
  });
});

describe('confirmation et création de commande', () => {
  const confirmSession = (extra: Record<string, unknown> = {}): void => {
    mockSessions.set(PHONE, {
      phoneNumber: PHONE,
      state: 'ORDERING',
      orderFlow: OrderFlowState.CONFIRM_ORDER,
      orderAddress: 'Médina, Dakar',
      cart: [{ productId: 'p1', name: 'Riz 5kg', quantity: 2, unitPrice: 2500 }],
      ...extra,
    });
  };

  it('réponse inconnue : rappel des choix, aucune commande créée', async () => {
    confirmSession();
    await say('peut-être');
    expect(lastToClient()).toContain('« 1 »');
    expect(mockCreateOrder).not.toHaveBeenCalled();
  });

  it('COD : commande créée SANS prix client, confirmée, commerçant notifié, panier vidé', async () => {
    confirmSession();
    await say('1');

    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
    const dto = mockCreateOrder.mock.calls[0][0] as Record<string, unknown>;
    expect(dto).toEqual({
      phoneNumber: PHONE,
      items: [{ productId: 'p1', quantity: 2 }], // ni unitPrice ni total : recalculés en base
      paymentMethod: 'COD',
      address: 'Médina, Dakar',
    });
    expect(mockUpdateOrderStatus).toHaveBeenCalledWith(ORDER_ID, 'CONFIRMED');
    expect(sentTo(MERCHANT)[0]).toContain('Nouvelle commande COD');
    expect(lastToClient()).toContain('Commande confirmée');
    // Confirmation transactionnelle : relayée par SMS si elle n'est pas lue
    expect(mockSend).toHaveBeenCalledWith(PHONE, expect.stringContaining('Commande confirmée'), {
      smsFallback: 'ORDER_CONFIRMATION',
    });
    expect(session()).toMatchObject({ state: 'COMPLETED', lastOrderId: ORDER_ID, cart: [] });
    expect(session().currentOrderId).toBeUndefined();
    expect(mockTrackConversion).toHaveBeenCalledWith(PHONE, ORDER_ID);
    expect(initiatePayment).not.toHaveBeenCalled();
  });

  it('Mobile Money : passe en AWAITING_PAYMENT, garde currentOrderId et lance le paiement', async () => {
    mockCreateOrder.mockResolvedValue({ id: ORDER_ID, total: 5000, paymentMethod: 'MOBILE_MONEY' });
    confirmSession();
    await say('2');

    expect(session()).toMatchObject({ state: 'AWAITING_PAYMENT', currentOrderId: ORDER_ID, cart: [] });
    expect(initiatePayment).toHaveBeenCalledWith(PHONE, ORDER_ID);
    expect(sentTo(MERCHANT)[0]).toContain('Mobile Money');
    expect(mockUpdateOrderStatus).not.toHaveBeenCalled();
  });

  it('Mobile Money : échec du lien de paiement → commande conservée, client invité à relancer', async () => {
    mockCreateOrder.mockResolvedValue({ id: ORDER_ID, total: 5000, paymentMethod: 'MOBILE_MONEY' });
    initiatePayment.mockRejectedValue(new Error('provider down'));
    confirmSession();
    await say('2');
    expect(lastToClient()).toContain('relancer');
    expect(session().state).toBe('AWAITING_PAYMENT');
  });

  it('stock épuisé à la création : message clair, retour IDLE, aucune notification commerçant', async () => {
    mockCreateOrder.mockRejectedValue(new InsufficientStockError('Riz 5kg', 2, 1));
    confirmSession();
    await say('1');
    expect(lastToClient()).toContain('Désolé');
    expect(session().state).toBe('IDLE');
    expect(sentTo(MERCHANT)).toHaveLength(0);
  });

  it('erreur technique à la création : message générique', async () => {
    mockCreateOrder.mockRejectedValue(new Error('db down'));
    confirmSession();
    await say('1');
    expect(lastToClient()).toContain('erreur est survenue');
    expect(session().state).toBe('IDLE');
  });

  it('panier vide + adresse absente : session expirée', async () => {
    confirmSession({ cart: [], orderAddress: undefined });
    await say('1');
    expect(lastToClient()).toContain('Session expirée');
    expect(mockCreateOrder).not.toHaveBeenCalled();
  });

  it('double appui sur « 1 » : UNE seule commande, second appui = « déjà enregistrée »', async () => {
    confirmSession();
    await Promise.all([say('1'), say('1')]);
    expect(mockCreateOrder).toHaveBeenCalledTimes(1);
    expect(sentTo(PHONE).some((m) => m.includes('déjà enregistrée'))).toBe(true);
  });

  it('une commande en cours de traitement bloque les messages suivants', async () => {
    confirmSession({ orderFlow: 'PROCESSING_ORDER' });
    await say('whatever');
    expect(lastToClient()).toContain('en cours de traitement');
  });

  it('notifications commerçant désactivées : commande OK, aucun message au commerçant', async () => {
    mockGetConfig.mockResolvedValue({ notifyMerchantOrders: false });
    confirmSession();
    await say('1');
    expect(mockCreateOrder).toHaveBeenCalled();
    expect(sentTo(MERCHANT)).toHaveLength(0);
  });

  it('échec d’envoi WhatsApp après création : la commande reste valide (pas de crash)', async () => {
    mockSend.mockRejectedValue(new Error('evolution down'));
    confirmSession();
    await expect(say('1')).resolves.toBeUndefined();
    expect(session()).toMatchObject({ state: 'COMPLETED', lastOrderId: ORDER_ID });
  });
});

describe('annulation et état inconnu', () => {
  it('« annuler » sans commande liée : panier vidé et flow réinitialisé', async () => {
    mockSessions.set(PHONE, {
      phoneNumber: PHONE,
      state: 'ORDERING',
      orderFlow: OrderFlowState.CART_REVIEW,
      cart: [{ productId: 'p1', name: 'Riz', quantity: 1, unitPrice: 100 }],
    });
    await say('annuler');
    expect(session()).toMatchObject({ state: 'IDLE', cart: [] });
    expect(mockCancelAndRestock).not.toHaveBeenCalled();
  });

  it('« annuler » avec commande PENDING liée : annulée avec restauration du stock', async () => {
    mockSessions.set(PHONE, { phoneNumber: PHONE, state: 'ORDERING', orderFlow: OrderFlowState.CONFIRM_ORDER, currentOrderId: ORDER_ID });
    await say('annuler');
    expect(mockCancelAndRestock).toHaveBeenCalledWith(ORDER_ID, ['PENDING']);
    expect(lastToClient()).toContain('annulée');
  });

  it('« annuler » alors que la commande est déjà payée : refus explicite', async () => {
    mockCancelAndRestock.mockResolvedValue(false);
    mockGetOrderById.mockResolvedValue({ id: ORDER_ID, status: 'PAID' });
    mockSessions.set(PHONE, { phoneNumber: PHONE, state: 'ORDERING', orderFlow: OrderFlowState.CONFIRM_ORDER, currentOrderId: ORDER_ID });
    await say('annuler');
    expect(lastToClient()).toContain('payée');
    expect(lastToClient()).toContain('ne peut pas être annulée');
  });

  it('sous-état inconnu : on repart proprement', async () => {
    mockSessions.set(PHONE, { phoneNumber: PHONE, state: 'ORDERING', orderFlow: 'N_IMPORTE_QUOI' });
    await say('bonjour');
    expect(lastToClient()).toContain('Recommençons');
    expect(session().state).toBe('IDLE');
  });
});
