/**
 * Tests — langue préférée du client (language.service + session.language).
 *
 * Résolution : session (cache) → base (contact_preferences.language) →
 * défaut commerçant → français ; enregistrement du choix (base + session) ;
 * comportement « fail-safe » quand la base, la config ou Redis échouent.
 */
const mockFindUnique = jest.fn();
const mockUpsert = jest.fn();
const mockGetSession = jest.fn();
const mockUpdateSession = jest.fn();
const mockGetConfig = jest.fn();

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/config/database', () => ({
  prisma: {
    contactPreference: {
      findUnique: (...a: unknown[]): unknown => mockFindUnique(...a),
      upsert: (...a: unknown[]): unknown => mockUpsert(...a),
    },
  },
}));
jest.mock('../src/shared/session', () => ({
  sessionManager: {
    getSession: (...a: unknown[]): unknown => mockGetSession(...a),
    updateSession: (...a: unknown[]): unknown => mockUpdateSession(...a),
  },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: { getConfig: (...a: unknown[]): unknown => mockGetConfig(...a) },
}));

import {
  getDefaultLanguage,
  getStoredLanguage,
  resolveLanguage,
  setLanguage,
} from '../src/shared/i18n/language.service';
import { getSessionLanguage } from '../src/shared/i18n/session.language';

const PHONE = '22670123456';
const session = (language?: string): Record<string, unknown> => ({
  phoneNumber: PHONE,
  state: 'IDLE',
  lastActivity: 0,
  ...(language !== undefined && { language }),
});

beforeEach(() => {
  mockFindUnique.mockResolvedValue(null);
  mockUpsert.mockResolvedValue({});
  mockGetSession.mockResolvedValue(session());
  mockUpdateSession.mockResolvedValue(undefined);
  mockGetConfig.mockResolvedValue({ defaultLanguage: 'fr' });
});

describe('getDefaultLanguage', () => {
  it('prend la langue par défaut du commerçant si elle est prise en charge', async () => {
    mockGetConfig.mockResolvedValue({ defaultLanguage: 'dyu' });
    await expect(getDefaultLanguage()).resolves.toBe('dyu');
  });

  it('retombe sur fr pour une langue non prise en charge, une config absente ou une erreur', async () => {
    mockGetConfig.mockResolvedValue({ defaultLanguage: 'en' });
    await expect(getDefaultLanguage()).resolves.toBe('fr');
    mockGetConfig.mockResolvedValue(undefined);
    await expect(getDefaultLanguage()).resolves.toBe('fr');
    mockGetConfig.mockRejectedValue(new Error('db down'));
    await expect(getDefaultLanguage()).resolves.toBe('fr');
  });
});

describe('getStoredLanguage', () => {
  it('lit la langue en base sur le numéro normalisé', async () => {
    mockFindUnique.mockResolvedValue({ language: 'mos' });
    await expect(getStoredLanguage('+226 70 12 34 56')).resolves.toBe('mos');
    expect(mockFindUnique).toHaveBeenCalledWith({ where: { phone: PHONE }, select: { language: true } });
  });

  it('null si aucune ligne, valeur inconnue, numéro vide ou erreur base', async () => {
    mockFindUnique.mockResolvedValue(null);
    await expect(getStoredLanguage(PHONE)).resolves.toBeNull();
    mockFindUnique.mockResolvedValue({ language: null });
    await expect(getStoredLanguage(PHONE)).resolves.toBeNull();
    mockFindUnique.mockResolvedValue({ language: 'xx' });
    await expect(getStoredLanguage(PHONE)).resolves.toBeNull();
    mockFindUnique.mockRejectedValue(new Error('db down'));
    await expect(getStoredLanguage(PHONE)).resolves.toBeNull();
    mockFindUnique.mockClear();
    await expect(getStoredLanguage('')).resolves.toBeNull();
    expect(mockFindUnique).not.toHaveBeenCalled();
  });
});

describe('resolveLanguage', () => {
  it('utilise la langue en cache dans la session sans toucher la base', async () => {
    await expect(resolveLanguage(PHONE, session('dyu') as never)).resolves.toBe('dyu');
    expect(mockFindUnique).not.toHaveBeenCalled();
    expect(mockUpdateSession).not.toHaveBeenCalled();
  });

  it('lit la session elle-même si elle n’est pas fournie', async () => {
    mockGetSession.mockResolvedValue(session('mos'));
    await expect(resolveLanguage(PHONE)).resolves.toBe('mos');
    expect(mockFindUnique).not.toHaveBeenCalled();
  });

  it('sinon lit la base puis met la langue en cache dans la session', async () => {
    mockFindUnique.mockResolvedValue({ language: 'mos' });
    await expect(resolveLanguage(PHONE, session() as never)).resolves.toBe('mos');
    expect(mockUpdateSession).toHaveBeenCalledWith(PHONE, { language: 'mos' });
  });

  it('sans préférence en base : défaut commerçant (mis en cache aussi)', async () => {
    mockGetConfig.mockResolvedValue({ defaultLanguage: 'dyu' });
    await expect(resolveLanguage(PHONE, session() as never)).resolves.toBe('dyu');
    expect(mockUpdateSession).toHaveBeenCalledWith(PHONE, { language: 'dyu' });
  });

  it('ignore une valeur de session invalide', async () => {
    mockFindUnique.mockResolvedValue({ language: 'dyu' });
    await expect(resolveLanguage(PHONE, session('klingon') as never)).resolves.toBe('dyu');
  });

  it('fail-safe : base, config et Redis en panne → fr, sans lever', async () => {
    mockGetSession.mockRejectedValue(new Error('redis down'));
    mockFindUnique.mockRejectedValue(new Error('db down'));
    mockGetConfig.mockRejectedValue(new Error('db down'));
    mockUpdateSession.mockRejectedValue(new Error('redis down'));
    await expect(resolveLanguage(PHONE)).resolves.toBe('fr');
  });
});

describe('setLanguage', () => {
  it('enregistre en base (upsert sur le numéro normalisé) et dans la session', async () => {
    await setLanguage('+226 70 12 34 56', 'dyu');
    expect(mockUpsert).toHaveBeenCalledWith({
      where: { phone: PHONE },
      create: { phone: PHONE, language: 'dyu' },
      update: { language: 'dyu' },
    });
    expect(mockUpdateSession).toHaveBeenCalledWith('+226 70 12 34 56', { language: 'dyu' });
  });

  it('base en panne : la session est quand même mise à jour', async () => {
    mockUpsert.mockRejectedValue(new Error('db down'));
    await expect(setLanguage(PHONE, 'mos')).resolves.toBeUndefined();
    expect(mockUpdateSession).toHaveBeenCalledWith(PHONE, { language: 'mos' });
  });

  it('numéro vide : pas d’écriture base', async () => {
    await setLanguage('', 'fr');
    expect(mockUpsert).not.toHaveBeenCalled();
    expect(mockUpdateSession).toHaveBeenCalledWith('', { language: 'fr' });
  });
});

describe('getSessionLanguage', () => {
  it('lit la langue de la session', async () => {
    mockGetSession.mockResolvedValue(session('mos'));
    await expect(getSessionLanguage(PHONE)).resolves.toBe('mos');
  });

  it('fr si la session ne la connaît pas, est invalide, absente ou Redis en panne', async () => {
    mockGetSession.mockResolvedValue(session());
    await expect(getSessionLanguage(PHONE)).resolves.toBe('fr');
    mockGetSession.mockResolvedValue(session('xx'));
    await expect(getSessionLanguage(PHONE)).resolves.toBe('fr');
    mockGetSession.mockResolvedValue(undefined);
    await expect(getSessionLanguage(PHONE)).resolves.toBe('fr');
    mockGetSession.mockRejectedValue(new Error('redis down'));
    await expect(getSessionLanguage(PHONE)).resolves.toBe('fr');
  });
});
