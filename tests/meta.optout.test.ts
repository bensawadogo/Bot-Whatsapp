/**
 * Opt-out marketing (STOP / ARRÊT / DÉSABONNER) — conformité Meta. prisma mocké.
 */
const mockFind = jest.fn();
const mockUpsert = jest.fn();
const mockError = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: (...a: unknown[]): void => mockError(...a), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: {
    contactPreference: {
      findUnique: (...a: unknown[]): unknown => mockFind(...a),
      upsert: (...a: unknown[]): unknown => mockUpsert(...a),
    },
  },
}));

import { handleOptOutKeyword, isMarketingOptedOut } from '../src/shared/meta.optout';

const PHONE = '221771234567';

beforeEach(() => {
  mockFind.mockReset();
  mockUpsert.mockReset().mockResolvedValue({});
  mockError.mockReset();
});

describe('isMarketingOptedOut', () => {
  it('désinscrit si marketingOptOutAt est renseigné', async () => {
    mockFind.mockResolvedValue({ marketingOptOutAt: new Date() });
    await expect(isMarketingOptedOut(PHONE)).resolves.toBe(true);
  });

  it.each([null, { marketingOptOutAt: null }])('inscrit (ou inconnu) : %j', async (row) => {
    mockFind.mockResolvedValue(row);
    await expect(isMarketingOptedOut(PHONE)).resolves.toBe(false);
  });

  it('normalise le numéro avant la requête', async () => {
    mockFind.mockResolvedValue(null);
    await isMarketingOptedOut('+221 77 123 45 67');
    expect(mockFind).toHaveBeenCalledWith({ where: { phone: PHONE }, select: { marketingOptOutAt: true } });
  });

  it('FAIL-SAFE : en cas d’erreur base, le contact est considéré DÉSINSCRIT (aucun marketing envoyé)', async () => {
    mockFind.mockRejectedValue(new Error('db down'));
    await expect(isMarketingOptedOut(PHONE)).resolves.toBe(true);
    expect(mockError).toHaveBeenCalledTimes(1);
  });
});

describe('handleOptOutKeyword', () => {
  it.each([
    ['stop', 'STOP'],
    ['STOP', 'STOP'],
    ['  Stop  ', 'STOP'],
    ['STOP !!!', 'STOP'],
    ['stop2', 'STOP'], // chiffres et ponctuation ignorés : dans le doute on honore le STOP
    ['Arrêt', 'ARRET'],
    ['arret', 'ARRET'],
    ['ARRÊT.', 'ARRET'],
    ['désabonner', 'DESABONNER'],
    ['Désinscrire', 'DESINSCRIRE'],
    ['unsubscribe', 'UNSUBSCRIBE'],
  ])('« %s » → opt-out enregistré (%s)', async (text, label) => {
    await expect(handleOptOutKeyword(PHONE, text)).resolves.toBe(true);
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { phone: PHONE },
      create: { phone: PHONE, marketingOptOutAt: expect.any(Date), optOutKeyword: label },
      update: { marketingOptOutAt: expect.any(Date), optOutKeyword: label },
    });
  });

  it.each([
    'stop please',
    'je veux arrêter ma commande',
    'ne pas arrêter',
    'stopper',
    'bonjour',
    '',
    '1',
  ])('« %s » : message normal, aucune désinscription', async (text) => {
    await expect(handleOptOutKeyword(PHONE, text)).resolves.toBe(false);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('numéro vide ou invalide : rien enregistré', async () => {
    await expect(handleOptOutKeyword('', 'STOP')).resolves.toBe(false);
    expect(mockUpsert).not.toHaveBeenCalled();
  });

  it('le numéro est normalisé (+, espaces, JID WhatsApp)', async () => {
    await handleOptOutKeyword('221771234567@s.whatsapp.net', 'STOP');
    expect(mockUpsert.mock.calls[0][0].where).toEqual({ phone: PHONE });
  });

  it('une panne base se propage (l’appelant ne doit pas croire la désinscription faite)', async () => {
    mockUpsert.mockRejectedValue(new Error('db down'));
    await expect(handleOptOutKeyword(PHONE, 'STOP')).rejects.toThrow('db down');
  });
});
