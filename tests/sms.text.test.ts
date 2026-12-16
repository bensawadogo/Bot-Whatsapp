/**
 * Relais SMS — mise en forme : GSM-7 de base, sans emoji ni lien ni mise en
 * forme WhatsApp, une ligne, 160 caractères au plus.
 */
import { SMS_MAX_LENGTH, isGsm7, toSmsText } from '../src/shared/sms/sms.text';

describe('toSmsText', () => {
  it('retire emoji, gras/barré WhatsApp et sauts de ligne', () => {
    expect(toSmsText('✅ *Paiement confirmé* !\n\n🧾 Reçu — Commande #AB12\n~Total~ : 1 500 FCFA')).toBe(
      'Paiement confirmé! Recu - Commande #AB12 Total: 1 500 FCFA',
    );
  });

  it('translittère les caractères hors GSM-7 (ê, ç, ô, œ, guillemets, points de suspension)', () => {
    const sms = toSmsText('Prête « à emporter » — ça arrive… cœur’s ô {OK} [1] 10€');
    expect(sms).toBe('Prete "à emporter" - ca arrive... coeur\'s o (OK) (1) 10EUR');
    expect(isGsm7(sms)).toBe(true);
  });

  it('supprime les liens (http, https, www)', () => {
    expect(toSmsText('Payez ici https://pay.example.com/x?a=1 ou www.exemple.com merci')).toBe('Payez ici ou merci');
  });

  it(`tronque à ${SMS_MAX_LENGTH} caractères sur une limite de mot, avec « ... »`, () => {
    const long = 'mot '.repeat(80);
    const sms = toSmsText(long);
    expect(sms.length).toBeLessThanOrEqual(SMS_MAX_LENGTH);
    expect(sms.endsWith('mot...')).toBe(true);
  });

  it('tronque un mot unique trop long sans le couper en dehors de la limite', () => {
    const sms = toSmsText('a'.repeat(400));
    expect(sms).toHaveLength(SMS_MAX_LENGTH);
    expect(sms.endsWith('...')).toBe(true);
  });

  it('ajoute le préfixe (nom de la boutique) dans la limite', () => {
    const sms = toSmsText('x '.repeat(200), { prefix: 'Boutique Awa 🌟', maxLength: 40 });
    expect(sms.startsWith('Boutique Awa: x x')).toBe(true);
    expect(sms.length).toBeLessThanOrEqual(40);
  });

  it('préfixe vide → pas de « : » parasite ; texte court inchangé', () => {
    expect(toSmsText('Bonjour', { prefix: '' })).toBe('Bonjour');
    expect(toSmsText('Bonjour')).toBe('Bonjour');
  });

  it('le texte produit est toujours en GSM-7 de base', () => {
    const inputs = ['🚗 Votre commande #ab12 arrive bientôt. Préparez le paiement.', '📦 Colis récupéré — commande #x', 'Ñandú ¿qué? ß Æ'];
    for (const input of inputs) expect(isGsm7(toSmsText(input))).toBe(true);
  });
});

describe('isGsm7', () => {
  it('détecte les caractères hors alphabet', () => {
    expect(isGsm7('Commande confirmée')).toBe(true);
    expect(isGsm7('ça')).toBe(false);
    expect(isGsm7('✅')).toBe(false);
  });
});
