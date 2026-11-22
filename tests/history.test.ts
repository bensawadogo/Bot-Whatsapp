/**
 * Tests — historique conversationnel Redis (liste, plus récent en tête).
 * Redis est remplacé par un faux en mémoire qui reproduit lpush/ltrim/lrange/
 * expire/del : on teste le comportement (plafond, ordre, TTL), pas seulement les appels.
 */
import { config } from '../src/config/env';
import { redis } from '../src/config/redis';
import { history } from '../src/shared/history';

jest.mock('../src/config/redis', () => ({
  redis: { multi: jest.fn(), lrange: jest.fn(), del: jest.fn() },
}));

const redisMock = redis as unknown as { multi: jest.Mock; lrange: jest.Mock; del: jest.Mock };

const lists = new Map<string, string[]>();
const ttls = new Map<string, number>();

function buildMulti(): Record<string, jest.Mock> {
  const ops: Array<() => void> = [];
  const chain: Record<string, jest.Mock> = {};
  chain.lpush = jest.fn((key: string, value: string) => {
    ops.push(() => lists.set(key, [value, ...(lists.get(key) ?? [])]));
    return chain;
  });
  chain.ltrim = jest.fn((key: string, start: number, stop: number) => {
    ops.push(() => lists.set(key, (lists.get(key) ?? []).slice(start, stop + 1)));
    return chain;
  });
  chain.expire = jest.fn((key: string, seconds: number) => {
    ops.push(() => ttls.set(key, seconds));
    return chain;
  });
  chain.exec = jest.fn(async () => {
    ops.forEach((op) => op());
    return [];
  });
  return chain;
}

const PHONE = '221771234567';
const KEY = `${config.redis.prefix}history:${PHONE}`;

beforeEach(() => {
  lists.clear();
  ttls.clear();
  redisMock.multi.mockReset();
  redisMock.lrange.mockReset();
  redisMock.del.mockReset();
  redisMock.multi.mockImplementation(buildMulti);
  redisMock.lrange.mockImplementation(async (key: string, start: number, stop: number) =>
    (lists.get(key) ?? []).slice(start, stop + 1),
  );
  redisMock.del.mockImplementation(async (key: string) => (lists.delete(key) ? 1 : 0));
});

describe('history.append', () => {
  it('stocke l’entrée sous {prefix}history:{phone} avec un horodatage', async () => {
    const before = Date.now();
    await history.append(PHONE, { fromMe: false, text: 'Bonjour', type: 'text' });

    const stored = JSON.parse((lists.get(KEY) as string[])[0] as string);
    expect(stored).toMatchObject({ fromMe: false, text: 'Bonjour', type: 'text' });
    expect(stored.at).toBeGreaterThanOrEqual(before);
    expect(stored.at).toBeLessThanOrEqual(Date.now());
  });

  it('aligne le TTL sur celui des sessions (config.redis.sessionTtl)', async () => {
    await history.append(PHONE, { fromMe: true, text: 'Salut', type: 'text' });

    expect(ttls.get(KEY)).toBe(config.redis.sessionTtl);
  });

  it('isole les historiques par client', async () => {
    await history.append('221770000001', { fromMe: false, text: 'A', type: 'text' });
    await history.append('221770000002', { fromMe: false, text: 'B', type: 'text' });

    expect(await history.get('221770000001')).toHaveLength(1);
    expect((await history.get('221770000002'))[0]?.text).toBe('B');
  });

  it('plafonne la liste à 100 messages en gardant les plus récents', async () => {
    for (let i = 0; i < 105; i++) {
      await history.append(PHONE, { fromMe: i % 2 === 0, text: `msg-${i}`, type: 'text' });
    }

    expect(lists.get(KEY)).toHaveLength(100);
    const all = await history.get(PHONE, 1000);
    expect(all).toHaveLength(100);
    expect(all[0]?.text).toBe('msg-104'); // le plus récent en tête
    expect(all[99]?.text).toBe('msg-5'); // msg-0..msg-4 ont été éliminés
  });
});

describe('history.get', () => {
  it('retourne les messages du plus récent au plus ancien', async () => {
    await history.append(PHONE, { fromMe: false, text: 'premier', type: 'text' });
    await history.append(PHONE, { fromMe: true, text: 'deuxième', type: 'text' });
    await history.append(PHONE, { fromMe: false, text: 'troisième', type: 'image' });

    const result = await history.get(PHONE);

    expect(result.map((e) => e.text)).toEqual(['troisième', 'deuxième', 'premier']);
    expect(result[0]?.type).toBe('image');
    expect(result[1]?.fromMe).toBe(true);
  });

  it('limite par défaut : 30 messages envoyés à l’agent', async () => {
    for (let i = 0; i < 40; i++) {
      await history.append(PHONE, { fromMe: false, text: `m${i}`, type: 'text' });
    }

    const result = await history.get(PHONE);

    expect(result).toHaveLength(30);
    expect(result[0]?.text).toBe('m39');
    expect(redisMock.lrange).toHaveBeenCalledWith(KEY, 0, 29);
  });

  it('respecte une limite explicite', async () => {
    for (let i = 0; i < 10; i++) {
      await history.append(PHONE, { fromMe: false, text: `m${i}`, type: 'text' });
    }

    expect(await history.get(PHONE, 3)).toHaveLength(3);
  });

  it('historique inexistant : tableau vide', async () => {
    await expect(history.get('221779999999')).resolves.toEqual([]);
  });

  it('ignore les entrées corrompues sans faire échouer la lecture', async () => {
    lists.set(KEY, [
      JSON.stringify({ fromMe: false, text: 'valide', type: 'text', at: 1 }),
      '{pas du json',
      JSON.stringify({ fromMe: true, text: 'valide 2', type: 'text', at: 2 }),
    ]);

    const result = await history.get(PHONE);

    expect(result.map((e) => e.text)).toEqual(['valide', 'valide 2']);
  });
});

describe('history.clear', () => {
  it('efface l’historique du client (fin d’escalade)', async () => {
    await history.append(PHONE, { fromMe: false, text: 'x', type: 'text' });

    await history.clear(PHONE);

    expect(redisMock.del).toHaveBeenCalledWith(KEY);
    await expect(history.get(PHONE)).resolves.toEqual([]);
  });

  it('n’efface pas l’historique des autres clients', async () => {
    await history.append('221770000001', { fromMe: false, text: 'A', type: 'text' });
    await history.append('221770000002', { fromMe: false, text: 'B', type: 'text' });

    await history.clear('221770000001');

    expect(await history.get('221770000002')).toHaveLength(1);
  });
});
