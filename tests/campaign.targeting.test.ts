/**
 * Ciblage des campagnes (RÈGLE META 1 : opt-in strict, jamais de STOP, fenêtre 24 h).
 *
 * `prisma.$queryRaw` est mocké : on ne valide PAS le SQL lui-même (pas de
 * PostgreSQL ici) mais la CONSTRUCTION de la requête — fragments obligatoires
 * (fromMe = false, exclusion opt-out), bornes de dates par segment, curseur,
 * LIMIT, et surtout l'absence d'interpolation non paramétrée (injection).
 */
import type { Prisma } from '@prisma/client';

const mockQueryRaw = jest.fn();

jest.mock('../src/config/database', () => ({
  prisma: { $queryRaw: (...args: unknown[]): unknown => mockQueryRaw(...args) },
}));
jest.mock('../src/shared/meta.compliance', () => ({
  SERVICE_WINDOW_MS: 24 * 60 * 60 * 1000,
}));

import {
  countEligibleContacts,
  ELIGIBLE_PAGE_SIZE,
  getEligibleContacts,
  segmentRequiresTemplate,
} from '../src/modules/campaigns/campaign.targeting';

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date('2026-11-21T12:00:00.000Z');
const ago = (ms: number): Date => new Date(NOW.getTime() - ms);

/** Dernière requête SQL passée à $queryRaw (texte paramétré $1.. + valeurs). */
function lastQuery(): { text: string; values: unknown[] } {
  const calls = mockQueryRaw.mock.calls;
  const sql = calls[calls.length - 1]?.[0] as Prisma.Sql;
  return { text: sql.text.replace(/\s+/g, ' ').trim(), values: sql.values };
}

beforeEach(() => {
  mockQueryRaw.mockReset();
  mockQueryRaw.mockResolvedValue([]);
});

describe('segmentRequiresTemplate', () => {
  it('DORMANT exige un template Meta approuvé (hors fenêtre 24 h)', () => {
    expect(segmentRequiresTemplate('DORMANT')).toBe(true);
  });

  it.each(['ALL', 'ACTIVE_30', 'ACTIVE_90', 'NEW', 'inconnu', ''])('%p n\'exige pas de template', (segment) => {
    expect(segmentRequiresTemplate(segment)).toBe(false);
  });
});

describe('getEligibleContacts — garde-fous Meta communs à tous les segments', () => {
  it.each(['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT', 'NEW'])(
    '%s : uniquement les entrants (fromMe = false) et JAMAIS les opt-out (STOP)',
    async (segment) => {
      await getEligibleContacts('m1', segment, { now: NOW });
      const { text } = lastQuery();
      expect(text).toContain('FROM "conversation_logs" cl');
      expect(text).toContain('cl."fromMe" = false');
      // LEFT JOIN + IS NULL : exclut les STOP, garde ceux sans ligne de préférence
      expect(text).toContain('LEFT JOIN "contact_preferences" cp ON cp."phone" = cl."phone"');
      expect(text).toContain('cp."marketingOptOutAt" IS NULL');
      expect(text).toContain('length(cl."phone") >= 8');
      expect(text).toContain('GROUP BY cl."phone"');
    },
  );

  it('trie par numéro croissant et borne la page (LIMIT paramétré, défaut 500)', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW });
    const { text, values } = lastQuery();
    expect(text).toMatch(/ORDER BY "phone" ASC LIMIT \$\d+$/);
    expect(values).toEqual([ELIGIBLE_PAGE_SIZE]);
    expect(ELIGIBLE_PAGE_SIZE).toBe(500);
  });

  it('renvoie les numéros dans l\'ordre reçu de la base', async () => {
    mockQueryRaw.mockResolvedValue([{ phone: '221770000001' }, { phone: '221770000002' }]);
    await expect(getEligibleContacts('m1', 'ALL', { now: NOW })).resolves.toEqual([
      '221770000001',
      '221770000002',
    ]);
  });

  it('renvoie une liste vide si personne n\'est éligible', async () => {
    await expect(getEligibleContacts('m1', 'ACTIVE_30', { now: NOW })).resolves.toEqual([]);
  });

  it('propage l\'erreur base (jamais de liste partielle silencieuse)', async () => {
    mockQueryRaw.mockRejectedValue(new Error('db down'));
    await expect(getEligibleContacts('m1', 'ALL', { now: NOW })).rejects.toThrow('db down');
  });
});

describe('getEligibleContacts — segments', () => {
  it('ALL : aucune borne de date (pas de HAVING), pas de filtre commandes', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW });
    const { text } = lastQuery();
    expect(text).not.toContain('HAVING');
    expect(text).not.toContain('"orders"');
  });

  it('ACTIVE_30 : dernier entrant >= now - 30 j', async () => {
    await getEligibleContacts('m1', 'ACTIVE_30', { now: NOW });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(values).toEqual([ago(30 * DAY_MS), 500]);
  });

  it('ACTIVE_90 : dernier entrant >= now - 90 j', async () => {
    await getEligibleContacts('m1', 'ACTIVE_90', { now: NOW });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(values).toEqual([ago(90 * DAY_MS), 500]);
  });

  it('DORMANT : dernier entrant STRICTEMENT avant now - 90 j (borne inverse)', async () => {
    await getEligibleContacts('m1', 'DORMANT', { now: NOW });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") < $1');
    expect(text).not.toContain('MAX(cl."createdAt") >=');
    expect(values).toEqual([ago(90 * DAY_MS), 500]);
  });

  it('NEW : exclut les numéros ayant déjà commandé, sans borne de date', async () => {
    await getEligibleContacts('m1', 'NEW', { now: NOW });
    const { text } = lastQuery();
    expect(text).toContain('AND NOT EXISTS (SELECT 1 FROM "orders" o WHERE o."phoneNumber" = cl."phone")');
    expect(text).not.toContain('HAVING');
  });

  it('le filtre « jamais commandé » est propre à NEW', async () => {
    for (const segment of ['ALL', 'ACTIVE_30', 'ACTIVE_90', 'DORMANT']) {
      await getEligibleContacts('m1', segment, { now: NOW });
      expect(lastQuery().text).not.toContain('NOT EXISTS');
    }
  });

  it('segment inconnu : aucune borne ajoutée et la valeur n\'est jamais injectée dans le SQL', async () => {
    const evil = "ALL'; DROP TABLE conversation_logs; --";
    await getEligibleContacts('m1', evil, { now: NOW });
    const { text, values } = lastQuery();
    expect(text).not.toContain('DROP');
    expect(text).not.toContain(evil);
    expect(text).not.toContain('HAVING');
    expect(values).toEqual([500]);
    // Toujours les garde-fous opt-in / opt-out
    expect(text).toContain('cl."fromMe" = false');
    expect(text).toContain('cp."marketingOptOutAt" IS NULL');
  });

  it('utilise la date courante quand `now` n\'est pas fourni', async () => {
    jest.useFakeTimers().setSystemTime(NOW);
    try {
      await getEligibleContacts('m1', 'ACTIVE_30');
      expect(lastQuery().values).toEqual([ago(30 * DAY_MS), 500]);
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('getEligibleContacts — fenêtre de service 24 h (inWindowOnly)', () => {
  it('ALL + inWindowOnly : dernier entrant >= now - 24 h', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW, inWindowOnly: true });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(values).toEqual([ago(DAY_MS), 500]);
  });

  it('ACTIVE_30 + inWindowOnly : combine 30 j ET 24 h (AND, la plus stricte gagne)', async () => {
    await getEligibleContacts('m1', 'ACTIVE_30', { now: NOW, inWindowOnly: true });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1 AND MAX(cl."createdAt") >= $2');
    expect(values).toEqual([ago(30 * DAY_MS), ago(DAY_MS), 500]);
  });

  it('NEW + inWindowOnly : garde NOT EXISTS et ajoute la borne 24 h', async () => {
    await getEligibleContacts('m1', 'NEW', { now: NOW, inWindowOnly: true });
    const { text, values } = lastQuery();
    expect(text).toContain('NOT EXISTS');
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(values).toEqual([ago(DAY_MS), 500]);
  });

  it('DORMANT + inWindowOnly : conditions contradictoires (< 90 j ET >= 24 h) → aucun contact hors fenêtre', async () => {
    await getEligibleContacts('m1', 'DORMANT', { now: NOW, inWindowOnly: true });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") < $1 AND MAX(cl."createdAt") >= $2');
    expect(values).toEqual([ago(90 * DAY_MS), ago(DAY_MS), 500]);
  });

  it('inWindowOnly absent ou false : aucune borne 24 h', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW });
    expect(lastQuery().text).not.toContain('HAVING');
    await getEligibleContacts('m1', 'ALL', { now: NOW, inWindowOnly: false });
    expect(lastQuery().text).not.toContain('HAVING');
  });
});

describe('getEligibleContacts — pagination par curseur', () => {
  it('afterPhone : filtre `phone > $n` AVANT le GROUP BY, valeur paramétrée', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW, afterPhone: '221770000500' });
    const { text, values } = lastQuery();
    expect(text).toContain('AND cl."phone" > $1');
    expect(text.indexOf('cl."phone" > $1')).toBeLessThan(text.indexOf('GROUP BY'));
    expect(values).toEqual(['221770000500', 500]);
  });

  it('sans afterPhone (ou chaîne vide) : pas de curseur', async () => {
    await getEligibleContacts('m1', 'ALL', { now: NOW });
    expect(lastQuery().text).not.toContain('cl."phone" >');
    await getEligibleContacts('m1', 'ALL', { now: NOW, afterPhone: '' });
    expect(lastQuery().text).not.toContain('cl."phone" >');
  });

  it('afterPhone malveillant : jamais interpolé dans le texte SQL (paramètre lié)', async () => {
    const evil = "1' OR '1'='1'; DROP TABLE contact_preferences; --";
    await getEligibleContacts('m1', 'ALL', { now: NOW, afterPhone: evil });
    const { text, values } = lastQuery();
    expect(text).not.toContain('DROP');
    expect(text).not.toContain("OR '1'");
    expect(values).toContain(evil);
  });

  it('ordre des paramètres : curseur, puis bornes HAVING, puis LIMIT', async () => {
    await getEligibleContacts('m1', 'ACTIVE_90', {
      now: NOW,
      inWindowOnly: true,
      afterPhone: '221770000500',
      take: 50,
    });
    const { text, values } = lastQuery();
    expect(text).toContain('cl."phone" > $1');
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $2 AND MAX(cl."createdAt") >= $3');
    expect(text).toMatch(/LIMIT \$4$/);
    expect(values).toEqual(['221770000500', ago(90 * DAY_MS), ago(DAY_MS), 50]);
  });

  it('parcours complet par curseur : la page suivante repart du dernier numéro', async () => {
    mockQueryRaw
      .mockResolvedValueOnce([{ phone: '221770000001' }, { phone: '221770000002' }])
      .mockResolvedValueOnce([{ phone: '221770000003' }])
      .mockResolvedValueOnce([]);
    const all: string[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await getEligibleContacts('m1', 'ALL', { now: NOW, take: 2, afterPhone: cursor });
      if (page.length === 0) break;
      all.push(...page);
      cursor = page[page.length - 1];
    }
    expect(all).toEqual(['221770000001', '221770000002', '221770000003']);
    const cursors = mockQueryRaw.mock.calls.map((c) => (c[0] as Prisma.Sql).values[0]);
    expect(cursors).toEqual([2, '221770000002', '221770000003']);
  });
});

describe('getEligibleContacts — taille de page (take)', () => {
  it.each([
    [undefined, 500],
    [1, 1],
    [250, 250],
    [5_000, 5_000],
    [5_001, 5_000],
    [1_000_000, 5_000],
    [0, 1],
    [-10, 1],
    [12.9, 12],
  ])('take=%p → LIMIT %p', async (take, expected) => {
    await getEligibleContacts('m1', 'ALL', { now: NOW, take });
    const values = lastQuery().values;
    expect(values[values.length - 1]).toBe(expected);
  });
});

describe('countEligibleContacts', () => {
  it('COUNT SQL sur la même sous-requête : mêmes garde-fous, sans ORDER BY ni LIMIT', async () => {
    mockQueryRaw.mockResolvedValue([{ count: BigInt(42) }]);
    const count = await countEligibleContacts('m1', 'ACTIVE_30', { now: NOW });
    expect(count).toBe(42);
    expect(typeof count).toBe('number');
    const { text, values } = lastQuery();
    expect(text).toContain('SELECT COUNT(*)::bigint AS "count" FROM (');
    expect(text).toContain(') AS eligible');
    expect(text).toContain('cl."fromMe" = false');
    expect(text).toContain('cp."marketingOptOutAt" IS NULL');
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(text).not.toContain('ORDER BY');
    expect(text).not.toContain('LIMIT');
    expect(values).toEqual([ago(30 * DAY_MS)]);
  });

  it('inWindowOnly : ajoute la borne 24 h', async () => {
    mockQueryRaw.mockResolvedValue([{ count: BigInt(3) }]);
    await countEligibleContacts('m1', 'ALL', { now: NOW, inWindowOnly: true });
    const { text, values } = lastQuery();
    expect(text).toContain('HAVING MAX(cl."createdAt") >= $1');
    expect(values).toEqual([ago(DAY_MS)]);
  });

  it('NEW : exclut les clients ayant déjà commandé', async () => {
    mockQueryRaw.mockResolvedValue([{ count: BigInt(0) }]);
    await countEligibleContacts('m1', 'NEW', { now: NOW });
    expect(lastQuery().text).toContain('NOT EXISTS');
  });

  it('ne reçoit aucun curseur (compte la population entière)', async () => {
    mockQueryRaw.mockResolvedValue([{ count: BigInt(0) }]);
    await countEligibleContacts('m1', 'ALL', { now: NOW });
    expect(lastQuery().text).not.toContain('cl."phone" >');
  });

  it('retourne 0 si la base ne renvoie aucune ligne', async () => {
    mockQueryRaw.mockResolvedValue([]);
    await expect(countEligibleContacts('m1', 'ALL', { now: NOW })).resolves.toBe(0);
  });

  it('segment inconnu : pas d\'injection, garde-fous conservés', async () => {
    mockQueryRaw.mockResolvedValue([{ count: BigInt(1) }]);
    const evil = "NEW'); DELETE FROM orders; --";
    await countEligibleContacts('m1', evil, { now: NOW });
    const { text } = lastQuery();
    expect(text).not.toContain('DELETE');
    expect(text).toContain('cp."marketingOptOutAt" IS NULL');
  });
});
