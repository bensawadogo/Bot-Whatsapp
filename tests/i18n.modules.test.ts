/**
 * Tests — les modules client (catalogue, commande) envoient leurs textes dans
 * la langue de la session (cache posé par le ConversationRouter).
 *
 * Le catalogue mooré est mocké avec des MARQUEURS DE TEST (pas du mooré) :
 * on vérifie la mécanique (clé lue dans la bonne langue, repli français sur
 * une valeur vide), pas une traduction.
 */
import { CatalogModule } from '../src/modules/catalog/catalog.module';
import * as catalogService from '../src/modules/catalog/catalog.service';
import { formatCartMessage, formatCodConfirmation, formatRecapMessage } from '../src/modules/orders/order.messages';
import { messageSender } from '../src/shared/sender';
import { sessionManager } from '../src/shared/session';
import { fr } from '../src/shared/i18n/fr';

jest.mock('../src/config/env', () => ({
  config: {
    server: { logLevel: 'error', isProduction: false },
    redis: { prefix: 'afribot:', sessionTtl: 1800 },
  },
}));
jest.mock('../src/config/redis', () => ({
  redis: { get: jest.fn().mockResolvedValue(null), set: jest.fn().mockResolvedValue('OK') },
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: jest.fn(), sendList: jest.fn(), sendImage: jest.fn(), sendButtons: jest.fn() },
}));
jest.mock('../src/shared/session', () => ({
  sessionManager: { setState: jest.fn(), updateSession: jest.fn(), getSession: jest.fn() },
  ConversationStateEnum: { IDLE: 'IDLE', BROWSING_CATALOG: 'BROWSING_CATALOG', ORDERING: 'ORDERING' },
}));
jest.mock('../src/modules/catalog/catalog.service', () => ({
  listProductsPaginated: jest.fn(),
  getProductById: jest.fn(),
}));
jest.mock('../src/shared/i18n/mos', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { fr: frCatalog } = require('../src/shared/i18n/fr') as { fr: Record<string, string> };
  const empty = Object.fromEntries(Object.keys(frCatalog).map((k) => [k, '']));
  return {
    mos: {
      ...empty,
      'catalog.empty': '[test-mos] vide',
      'catalog.noMatch': '[test-mos] rien',
      'order.cart.header': '[test-mos] panier',
      'order.codConfirmed': '[test-mos] {ref} {total}',
    },
  };
});

const PHONE = '22670123456';
const svc = catalogService as jest.Mocked<typeof catalogService>;
const sender = messageSender as jest.Mocked<typeof messageSender>;
const sm = sessionManager as jest.Mocked<typeof sessionManager>;

const sessionIn = (language?: string): never =>
  ({ phoneNumber: PHONE, state: 'BROWSING_CATALOG', lastActivity: 0, language }) as never;

describe('CatalogModule — langue de la session', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sm.updateSession.mockResolvedValue();
    svc.listProductsPaginated.mockResolvedValue({ products: [], total: 0, page: 1, limit: 10, totalPages: 0 });
  });

  it('mooré (rempli) : texte du catalogue mooré', async () => {
    sm.getSession.mockResolvedValue(sessionIn('mos'));
    await new CatalogModule().sendCatalog(PHONE);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, '[test-mos] vide');
  });

  it('dioula (vide) : repli français', async () => {
    sm.getSession.mockResolvedValue(sessionIn('dyu'));
    await new CatalogModule().sendCatalog(PHONE);
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, fr['catalog.empty']);
  });

  it('sans langue en session ou session illisible : français', async () => {
    sm.getSession.mockResolvedValue(sessionIn());
    await new CatalogModule().handle(PHONE, 'riz');
    expect(sender.sendText).toHaveBeenCalledWith(PHONE, fr['catalog.noMatch']);

    sm.getSession.mockRejectedValue(new Error('redis down'));
    await new CatalogModule().sendCatalog(PHONE);
    expect(sender.sendText).toHaveBeenLastCalledWith(PHONE, fr['catalog.empty']);
  });
});

describe('order.messages — langue explicite', () => {
  const cart = [{ productId: 'p1', name: 'Riz', quantity: 2, unitPrice: 1000 }];

  it('panier : en-tête traduit, reste en repli français', () => {
    const text = formatCartMessage(cart, 'mos');
    expect(text.split('\n')[0]).toBe('[test-mos] panier');
    expect(text).toContain('1. Riz x2 — 2 000 FCFA');
    expect(text).toContain('Total : 2 000 FCFA');
    expect(text).toContain(fr['order.cart.help']);
  });

  it('panier / récapitulatif en français identiques à l’ancien format', () => {
    expect(formatCartMessage(cart, 'fr')).toBe(
      [
        '🛒 Votre panier :',
        '1. Riz x2 — 2 000 FCFA',
        'Total : 2 000 FCFA',
        '',
        '« commander » pour valider, « ajouter » pour un autre produit,',
        '« modifier N Q » pour changer une quantité, « retirer N » pour enlever',
        'une ligne, « vider » pour tout effacer.',
      ].join('\n'),
    );
    expect(formatRecapMessage(cart, 'Pissy, Ouaga', 'dyu')).toBe(
      [
        '📋 Récapitulatif de la commande :',
        '• Riz x2 — 2 000 FCFA',
        'Livraison : Pissy, Ouaga',
        'Total : 2 000 FCFA',
        '',
        'Paiement :',
        '1. À la livraison (espèces)',
        '2. Mobile Money (Wave, Orange, MTN, Moov)',
        '',
        'Répondez 1 ou 2 (ou « annuler »).',
      ].join('\n'),
    );
  });

  it('confirmation COD : placeholders interpolés dans la traduction', () => {
    expect(formatCodConfirmation('AB12', 2000, 'mos')).toBe('[test-mos] AB12 2 000 FCFA');
    expect(formatCodConfirmation('AB12', 2000, 'fr')).toContain('Total à payer à la livraison : 2 000 FCFA');
  });
});
