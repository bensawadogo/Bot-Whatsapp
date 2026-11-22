/**
 * Tests — normalisation des numéros (source unique : src/shared/phone.ts).
 * Toute comparaison de numéros (commerçant, livreur, client) passe par ces fonctions.
 */
import { normalizePhone, redactPhone, samePhone } from '../src/shared/phone';

describe('normalizePhone', () => {
  it.each([
    ['221771234567', '221771234567'],
    ['+221 77 123 45 67', '221771234567'],
    ['221771234567@s.whatsapp.net', '221771234567'],
    ['  (221) 77-123-45-67  ', '221771234567'],
    ['', ''],
    ['abc', ''],
  ])('%j → %j', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });
});

describe('samePhone', () => {
  it('compare après normalisation (+, espaces, suffixe JID)', () => {
    expect(samePhone('+221 77 123 45 67', '221771234567@s.whatsapp.net')).toBe(true);
  });

  it('distingue deux numéros différents', () => {
    expect(samePhone('221771234567', '221771234568')).toBe(false);
  });

  it('ne considère JAMAIS deux valeurs vides/absentes comme identiques', () => {
    expect(samePhone(undefined, undefined)).toBe(false);
    expect(samePhone('', '')).toBe(false);
    expect(samePhone(null, '221771234567')).toBe(false);
    expect(samePhone('abc', 'xyz')).toBe(false);
  });
});

describe('redactPhone', () => {
  it('masque le milieu du numéro (logs sans PII)', () => {
    expect(redactPhone('+221 77 123 45 67')).toBe('2217****567');
  });

  it('masque entièrement un numéro trop court', () => {
    expect(redactPhone('12345')).toBe('****');
    expect(redactPhone('')).toBe('****');
  });

  it('ne révèle jamais le numéro complet', () => {
    expect(redactPhone('221771234567')).not.toContain('771234567');
  });
});
