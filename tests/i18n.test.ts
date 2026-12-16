/**
 * Tests — i18n des messages client (Phase 6, étape 1).
 *
 * Couvre : repli français (traduction vide / langue inconnue), interpolation
 * {placeholder}, parité des clés entre fr / mos / dyu, cohérence des
 * placeholders d'une traduction remplie, menu « langue » (noms + chiffres).
 */
import { fr } from '../src/shared/i18n/fr';
import { mos } from '../src/shared/i18n/mos';
import { dyu } from '../src/shared/i18n/dyu';
import {
  CATALOGS,
  DEFAULT_LANG,
  LANGS,
  LANGUAGE_NAMES,
  isLang,
  languageFromChoice,
  languageMenu,
  t,
  type MessageKey,
} from '../src/shared/i18n';

const placeholders = (text: string): string[] => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1] ?? '').sort();

describe('i18n — t()', () => {
  it('renvoie le texte français pour fr', () => {
    expect(t('fr', 'order.emptyCart')).toBe('Votre panier est vide. Tapez « catalogue » pour choisir un produit.');
  });

  it('retombe sur le français quand la traduction mooré / dioula est vide', () => {
    expect(mos['order.emptyCart']).toBe('');
    expect(dyu['order.emptyCart']).toBe('');
    expect(t('mos', 'order.emptyCart')).toBe(fr['order.emptyCart']);
    expect(t('dyu', 'order.emptyCart')).toBe(fr['order.emptyCart']);
  });

  it('retombe sur le français pour une langue inconnue, null ou undefined', () => {
    expect(t('wo', 'router.completed')).toBe(fr['router.completed']);
    expect(t(null, 'router.completed')).toBe(fr['router.completed']);
    expect(t(undefined, 'router.completed')).toBe(fr['router.completed']);
  });

  it('interpole les placeholders {nom} (chaînes et nombres)', () => {
    expect(t('fr', 'order.notAvailableIn', { product: 'Riz 25 kg', quantity: 3 })).toBe(
      'Désolé, « Riz 25 kg » n\'est pas disponible en 3 exemplaire(s).',
    );
    expect(t('fr', 'router.closed.hours', { open: '08', close: '19' })).toBe('Nos horaires : 08h — 19h.');
  });

  it('interpole aussi le repli français (traduction vide)', () => {
    expect(t('mos', 'order.alreadyRecorded', { ref: 'AB12CD34' })).toBe('Votre commande AB12CD34 est déjà enregistrée ✅');
  });

  it('laisse tel quel un placeholder sans valeur', () => {
    expect(t('fr', 'order.cancelledRef', {})).toBe('Commande {ref} annulée. Tapez « catalogue » pour recommencer.');
  });

  it("n'interprète pas une valeur interpolée (pas de double remplacement, pas de motif $)", () => {
    expect(t('fr', 'catalog.results', { query: '{query} $& $1' })).toBe('Résultats pour « {query} $& $1 »');
  });

  it('utilise une traduction remplie au lieu du français', () => {
    jest.isolateModules(() => {
      jest.doMock('../src/shared/i18n/mos', () => ({
        // Marqueur de test, PAS du mooré : vérifie seulement la mécanique.
        mos: { ...Object.fromEntries(Object.keys(fr).map((k) => [k, ''])), 'order.cancelledRef': '[test-mos] {ref}' },
      }));
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const i18n = require('../src/shared/i18n') as typeof import('../src/shared/i18n');
      expect(i18n.t('mos', 'order.cancelledRef', { ref: 'X1' })).toBe('[test-mos] X1');
      expect(i18n.t('mos', 'order.cancelled')).toBe(fr['order.cancelled']);
      expect(i18n.t('dyu', 'order.cancelledRef', { ref: 'X1' })).toBe(fr['order.cancelledRef'].replace('{ref}', 'X1'));
    });
    jest.dontMock('../src/shared/i18n/mos');
  });
});

describe('i18n — catalogues', () => {
  const frKeys = Object.keys(fr).sort();

  it.each(LANGS)('le catalogue %s a exactement les clés du français', (lang) => {
    expect(Object.keys(CATALOGS[lang]).sort()).toEqual(frKeys);
  });

  it('toutes les valeurs françaises sont non vides', () => {
    for (const key of frKeys) {
      expect(fr[key as MessageKey].trim()).not.toBe('');
    }
  });

  it.each(['mos', 'dyu'] as const)('les valeurs %s sont des chaînes ; une traduction remplie garde les placeholders du français', (lang) => {
    for (const key of frKeys as MessageKey[]) {
      const value = CATALOGS[lang][key];
      expect(typeof value).toBe('string');
      if (value.trim() !== '') {
        expect(placeholders(value)).toEqual(placeholders(fr[key]));
      }
    }
  });
});

describe('i18n — langues et menu « langue »', () => {
  it('isLang reconnaît fr / mos / dyu uniquement', () => {
    expect(LANGS).toEqual(['fr', 'mos', 'dyu']);
    expect(DEFAULT_LANG).toBe('fr');
    expect(isLang('fr')).toBe(true);
    expect(isLang('mos')).toBe(true);
    expect(isLang('dyu')).toBe(true);
    expect(isLang('wo')).toBe(false);
    expect(isLang('')).toBe(false);
    expect(isLang(null)).toBe(false);
    expect(isLang(3)).toBe(false);
  });

  it('le menu liste les trois langues par leur nom, numérotées', () => {
    const menu = languageMenu('fr');
    expect(menu).toContain(fr['language.menu']);
    expect(menu).toContain('1. Français');
    expect(menu).toContain('2. Mooré');
    expect(menu).toContain('3. Dioula');
    expect(LANGUAGE_NAMES).toEqual({ fr: 'Français', mos: 'Mooré', dyu: 'Dioula' });
  });

  it('le menu en mooré (non traduit) garde les noms et le titre français', () => {
    expect(languageMenu('mos')).toBe(languageMenu('fr'));
  });

  it('languageFromChoice : 1 → fr, 2 → mos, 3 → dyu, sinon null', () => {
    expect(languageFromChoice('1')).toBe('fr');
    expect(languageFromChoice('2')).toBe('mos');
    expect(languageFromChoice('3')).toBe('dyu');
    expect(languageFromChoice('0')).toBeNull();
    expect(languageFromChoice('4')).toBeNull();
    expect(languageFromChoice('12')).toBeNull();
    expect(languageFromChoice('moore')).toBeNull();
    expect(languageFromChoice('')).toBeNull();
  });

  it('le menu principal mentionne le mot-clé « langue »', () => {
    expect(t('fr', 'router.mainMenu')).toContain('« langue »');
  });
});
