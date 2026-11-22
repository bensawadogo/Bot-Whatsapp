/**
 * Templates WhatsApp (Meta) : rendu local et règles de conformité du catalogue.
 */
import {
  TEMPLATES,
  deliveryUpdateBody,
  orderConfirmationBody,
  paymentRequestBody,
  renderTemplate,
} from '../src/shared/templates';
import { checkMessageCompliance } from '../src/shared/meta.content';

describe('renderTemplate', () => {
  it('remplace {{1}}, {{2}}… par les valeurs', () => {
    expect(renderTemplate('DELIVERY_UPDATE', ['#AB12', '20'])).toBe(
      'Votre commande #AB12 est en route. Votre livreur arrive dans environ 20 minutes.',
    );
  });

  it('valeur manquante : le placeholder reste (pas de décalage des suivants)', () => {
    const out = renderTemplate('ORDER_CONFIRMATION', ['#AB12']);
    expect(out).toContain('#AB12');
    expect(out).toContain('{{2}}');
    expect(out).toContain('{{3}}');
  });

  it('valeurs en trop ignorées', () => {
    expect(renderTemplate('DELIVERY_UPDATE', ['#1', '5', 'inutile'])).not.toContain('inutile');
  });

  it('un template sans corps rend une chaîne vide', () => {
    const key = '__SANS_CORPS__';
    TEMPLATES[key] = { name: 'x', language: 'fr', category: 'UTILITY', components: [{ type: 'FOOTER', text: 'pied' }] };
    try {
      expect(renderTemplate(key, ['a'])).toBe('');
    } finally {
      delete TEMPLATES[key];
    }
  });
});

describe('helpers typés', () => {
  it('orderConfirmationBody arrondit le montant', () => {
    expect(orderConfirmationBody('#12', 4999.6, "aujourd'hui")).toBe(
      "Votre commande #12 a été confirmée. Montant : 5000 FCFA. Livraison prévue : aujourd'hui.",
    );
  });

  it('paymentRequestBody', () => {
    expect(paymentRequestBody('#12', 2500, '+22670000000')).toContain('2500 FCFA. Envoyez au +22670000000');
  });

  it('deliveryUpdateBody', () => {
    expect(deliveryUpdateBody('#12', 15)).toContain('environ 15 minutes');
  });
});

describe('règles Meta sur le catalogue de templates', () => {
  const all = Object.values(TEMPLATES);

  it('noms uniques, en snake_case, langue fr', () => {
    const names = all.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of all) {
      expect(t.name).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(t.language).toBe('fr');
    }
  });

  it('jamais MARKETING (coût + risque de bannissement)', () => {
    expect(all.every((t) => t.category === 'UTILITY')).toBe(true);
  });

  it('variables strictement séquentielles {{1}}..{{n}}, avec un exemple chacune', () => {
    for (const t of all) {
      const body = t.components.find((c) => c.type === 'BODY');
      const vars = [...(body?.text ?? '').matchAll(/\{\{(\d+)\}\}/g)].map((m) => Number(m[1]));
      expect(vars).toEqual(vars.map((_, i) => i + 1));
      expect(body?.example?.body_text[0]).toHaveLength(vars.length);
    }
  });

  it('le texte ne contient ni terme promotionnel, ni raccourcisseur d’URL, ni dépasse 1028 caractères', () => {
    for (const t of all) {
      const body = t.components.find((c) => c.type === 'BODY');
      expect(checkMessageCompliance(body?.text ?? '', 'service')).toEqual({ valid: true });
    }
  });
});
