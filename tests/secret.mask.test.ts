/**
 * Tests — masquage des secrets de la config renvoyée au dashboard.
 */
import {
  MASK_PREFIX,
  dropMaskedSecrets,
  isMaskedSecret,
  maskConfigSecrets,
  maskSecret,
} from '../src/shared/secret.mask';

describe('maskSecret', () => {
  it('ne garde que les 4 derniers caractères', () => {
    expect(maskSecret('EAAGm0PX4ZCpsBAxyz1234')).toBe(`${MASK_PREFIX}1234`);
  });

  it('masque entièrement un secret court (rien à deviner)', () => {
    expect(maskSecret('abcd1234')).toBe(MASK_PREFIX);
  });

  it.each([null, undefined, ''])('renvoie null pour %j', v => {
    expect(maskSecret(v)).toBeNull();
  });

  it('ne laisse jamais le secret complet dans le résultat', () => {
    const secret = 'EAAGm0PX4ZCpsBAxyz1234';
    expect(maskSecret(secret)).not.toContain('EAAGm0PX');
  });
});

describe('isMaskedSecret', () => {
  it('reconnaît un masque', () => {
    expect(isMaskedSecret('••••1234')).toBe(true);
    expect(isMaskedSecret(MASK_PREFIX)).toBe(true);
  });

  it('ne confond pas un vrai jeton avec un masque', () => {
    expect(isMaskedSecret('EAAGm0PX4ZCpsBAxyz1234')).toBe(false);
    expect(isMaskedSecret(null)).toBe(false);
    expect(isMaskedSecret(undefined)).toBe(false);
  });
});

describe('maskConfigSecrets', () => {
  it('masque waAccessToken et pawaPayToken, laisse le reste intact', () => {
    const view = { businessName: 'Boutique', waAccessToken: 'EAAGm0PX4ZCpsBAxyz1234', pawaPayToken: null };

    expect(maskConfigSecrets(view)).toEqual({
      businessName: 'Boutique',
      waAccessToken: '••••1234',
      pawaPayToken: null,
    });
  });

  it('ne modifie pas l’objet d’origine (le cache Redis garde le vrai jeton)', () => {
    const view = { waAccessToken: 'EAAGm0PX4ZCpsBAxyz1234', pawaPayToken: 'pawa-token-secret-9999' };
    maskConfigSecrets(view);
    expect(view.waAccessToken).toBe('EAAGm0PX4ZCpsBAxyz1234');
  });
});

describe('dropMaskedSecrets', () => {
  it('retire un secret encore masqué : enregistrer le formulaire n’écrase pas le vrai jeton', () => {
    const out = dropMaskedSecrets({ businessName: 'Boutique', waAccessToken: '••••1234' });
    expect(out).toEqual({ businessName: 'Boutique' });
    expect('waAccessToken' in out).toBe(false);
  });

  it('conserve un NOUVEAU secret saisi par le commerçant', () => {
    expect(dropMaskedSecrets({ waAccessToken: 'EAAnouveauJeton999999' })).toEqual({
      waAccessToken: 'EAAnouveauJeton999999',
    });
  });

  it('conserve null (effacement volontaire du jeton)', () => {
    expect(dropMaskedSecrets({ pawaPayToken: null })).toEqual({ pawaPayToken: null });
  });
});
