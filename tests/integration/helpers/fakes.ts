/**
 * Infrastructure des tests d'INTÉGRATION (avec mocks aux frontières).
 *
 * Les modules métier sont les VRAIS (routeur, commande, paiement, sender,
 * conformité Meta, session…). Seules les frontières externes sont remplacées :
 *   - PostgreSQL → `fakeDb` : tables en mémoire, `where` / `orderBy` / `include`
 *     essentiels, contrainte d'unicité sur `payment.transactionId`, transactions
 *     avec ROLLBACK (un échec en cours de route restaure les tables) ;
 *   - Redis      → `fakeRedis` : clés, listes, `multi()` ;
 *   - HTTP       → `http` : appels sortants d'Evolution API et des fournisseurs.
 *
 * Ce que ces fakes NE prouvent PAS : la syntaxe SQL réelle, les index, les
 * verrous de lignes. Ils vérifient le câblage et la logique entre modules.
 */
import { randomUUID } from 'node:crypto';

type Row = Record<string, unknown>;

// ---------------------------------------------------------------------------
// where / orderBy / data
// ---------------------------------------------------------------------------

function comparable(value: unknown): number | string {
  if (value instanceof Date) return value.getTime();
  return value as number | string;
}

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond !== null && typeof cond === 'object' && !(cond instanceof Date)) {
    return Object.entries(cond as Row).every(([op, arg]) => {
      switch (op) {
        case 'in':
          return (arg as unknown[]).includes(value);
        case 'notIn':
          return !(arg as unknown[]).includes(value);
        case 'not':
          return !matchValue(value, arg);
        case 'gte':
          return comparable(value) >= comparable(arg);
        case 'gt':
          return comparable(value) > comparable(arg);
        case 'lte':
          return comparable(value) <= comparable(arg);
        case 'lt':
          return comparable(value) < comparable(arg);
        case 'contains':
          return String(value).toLowerCase().includes(String(arg).toLowerCase());
        case 'startsWith':
          return String(value).startsWith(String(arg));
        case 'mode':
          return true;
        default:
          throw new Error(`fakeDb : opérateur « ${op} » non géré`);
      }
    });
  }
  return value === cond;
}

function matches(row: Row, where: Row | undefined): boolean {
  if (!where) return true;
  return Object.entries(where).every(([key, cond]) => {
    if (key === 'OR') return (cond as Row[]).some((w) => matches(row, w));
    if (key === 'AND') return (cond as Row[]).every((w) => matches(row, w));
    if (key === 'NOT') return !matches(row, cond as Row);
    return matchValue(row[key], cond);
  });
}

function applyData(row: Row, data: Row): void {
  for (const [key, value] of Object.entries(data)) {
    if (value !== null && typeof value === 'object' && !(value instanceof Date)) {
      const op = value as { increment?: number; decrement?: number };
      if (op.increment !== undefined) {
        row[key] = (row[key] as number) + op.increment;
        continue;
      }
      if (op.decrement !== undefined) {
        row[key] = (row[key] as number) - op.decrement;
        continue;
      }
    }
    row[key] = value;
  }
  row.updatedAt = new Date();
}

function sortRows(rows: Row[], orderBy: unknown): Row[] {
  if (!orderBy) return rows;
  const specs = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Record<string, 'asc' | 'desc'>[];
  return [...rows].sort((a, b) => {
    for (const spec of specs) {
      for (const [field, dir] of Object.entries(spec)) {
        const x = comparable(a[field]);
        const y = comparable(b[field]);
        if (x === y) continue;
        return (x < y ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
    }
    return 0;
  });
}

// ---------------------------------------------------------------------------
// Fausse base
// ---------------------------------------------------------------------------

interface Query {
  where?: Row;
  data?: Row;
  create?: Row;
  update?: Row;
  include?: Row;
  select?: Row;
  orderBy?: unknown;
  skip?: number;
  take?: number;
}

const MODELS = [
  'merchant',
  'merchantConfig',
  'product',
  'order',
  'orderItem',
  'payment',
  'delivery',
  'livreur',
  'conversationLog',
  'contactPreference',
  'campaign',
  'campaignContact',
] as const;
type ModelName = (typeof MODELS)[number];

export class FakeDb {
  readonly tables = {} as Record<ModelName, Row[]>;
  /** Journal des requêtes `model.operation` (assertions « jamais appelé »). */
  readonly calls: string[] = [];
  readonly prisma: Record<string, unknown>;

  constructor() {
    for (const name of MODELS) this.tables[name] = [];
    this.prisma = this.buildClient();
  }

  reset(): void {
    for (const name of MODELS) this.tables[name].length = 0;
    this.calls.length = 0;
  }

  /** Insère directement une ligne (jeu de données de départ). */
  insert(model: ModelName, row: Row): Row {
    const full: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...row };
    this.tables[model].push(full);
    return full;
  }

  find(model: ModelName, where: Row): Row | undefined {
    return this.tables[model].find((r) => matches(r, where));
  }

  count(model: ModelName, where: Row = {}): number {
    return this.tables[model].filter((r) => matches(r, where)).length;
  }

  /** Vue d'une ligne avec ses relations (`include`) et projection (`select`). */
  private view(model: ModelName, row: Row, q: Query): Row {
    let out: Row = { ...row };
    if (q.include?.items) out.items = this.tables.orderItem.filter((i) => i.orderId === row.id).map((i) => ({ ...i }));
    if (q.include?.payments) out.payments = this.tables.payment.filter((p) => p.orderId === row.id).map((p) => ({ ...p }));
    if (q.select) {
      out = Object.fromEntries(Object.keys(q.select).filter((k) => q.select?.[k]).map((k) => [k, row[k]]));
    }
    void model;
    return out;
  }

  private delegate(model: ModelName): Record<string, (q?: Query) => Promise<unknown>> {
    const table = this.tables[model];
    const log = (op: string): void => {
      this.calls.push(`${model}.${op}`);
    };
    const filter = (q?: Query): Row[] => table.filter((r) => matches(r, q?.where));

    return {
      create: async (q = {}) => {
        log('create');
        const data = { ...(q.data ?? {}) };
        const relationItems = (data.items as { create?: Row[] } | undefined)?.create;
        delete data.items;
        const row: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...data };
        if (model === 'payment' && table.some((r) => r.transactionId === row.transactionId)) {
          throw new Error('Unique constraint failed on the fields: (`transactionId`)');
        }
        if (model === 'product') row.isActive ??= true;
        table.push(row);
        for (const item of relationItems ?? []) {
          this.tables.orderItem.push({ id: randomUUID(), orderId: row.id, ...item });
        }
        return this.view(model, row, q);
      },
      findUnique: async (q = {}) => {
        log('findUnique');
        const row = filter(q)[0];
        return row ? this.view(model, row, q) : null;
      },
      findFirst: async (q = {}) => {
        log('findFirst');
        const row = sortRows(filter(q), q.orderBy)[0];
        return row ? this.view(model, row, q) : null;
      },
      findMany: async (q = {}) => {
        log('findMany');
        let rows = sortRows(filter(q), q.orderBy);
        if (q.skip) rows = rows.slice(q.skip);
        if (q.take !== undefined) rows = rows.slice(0, q.take);
        return rows.map((r) => this.view(model, r, q));
      },
      count: async (q = {}) => {
        log('count');
        return filter(q).length;
      },
      update: async (q = {}) => {
        log('update');
        const row = filter(q)[0];
        if (!row) throw new Error(`Record to update not found (${model})`);
        applyData(row, q.data ?? {});
        return this.view(model, row, q);
      },
      updateMany: async (q = {}) => {
        log('updateMany');
        const rows = filter(q);
        for (const row of rows) applyData(row, q.data ?? {});
        return { count: rows.length };
      },
      upsert: async (q = {}) => {
        log('upsert');
        const row = filter(q)[0];
        if (row) {
          applyData(row, q.update ?? {});
          return this.view(model, row, q);
        }
        const created: Row = { id: randomUUID(), createdAt: new Date(), updatedAt: new Date(), ...(q.create ?? {}) };
        table.push(created);
        return this.view(model, created, q);
      },
      delete: async (q = {}) => {
        log('delete');
        const row = filter(q)[0];
        if (row) table.splice(table.indexOf(row), 1);
        return row ?? null;
      },
    };
  }

  private buildClient(): Record<string, unknown> {
    const client: Record<string, unknown> = {};
    for (const name of MODELS) client[name] = this.delegate(name);

    client.$transaction = async (arg: unknown): Promise<unknown> => {
      if (typeof arg !== 'function') return Promise.all(arg as Promise<unknown>[]);
      // Snapshot → ROLLBACK si la transaction échoue (comme PostgreSQL).
      const snapshot = MODELS.map((m) => [m, structuredClone(this.tables[m])] as const);
      try {
        return await (arg as (tx: unknown) => Promise<unknown>)(client);
      } catch (err) {
        for (const [name, rows] of snapshot) {
          this.tables[name].length = 0;
          this.tables[name].push(...rows);
        }
        throw err;
      }
    };
    client.$queryRaw = async (): Promise<unknown[]> => [{ '?column?': 1 }];
    return client;
  }
}

export const fakeDb = new FakeDb();

// ---------------------------------------------------------------------------
// Faux Redis
// ---------------------------------------------------------------------------

interface RedisChain {
  lpush: (key: string, value: string) => RedisChain;
  ltrim: (key: string, start: number, stop: number) => RedisChain;
  expire: (...args: unknown[]) => RedisChain;
  exec: () => Promise<unknown[]>;
}

export class FakeRedis {
  readonly store = new Map<string, string>();
  readonly lists = new Map<string, string[]>();
  /** Si défini, toute commande lève cette erreur (simulation de panne Redis). */
  failWith: Error | null = null;

  reset(): void {
    this.store.clear();
    this.lists.clear();
    this.failWith = null;
  }

  private guard(): void {
    if (this.failWith) throw this.failWith;
  }

  async get(key: string): Promise<string | null> {
    this.guard();
    return this.store.get(key) ?? null;
  }

  async set(key: string, value: string, ...args: unknown[]): Promise<'OK' | null> {
    this.guard();
    if (args.includes('NX') && this.store.has(key)) return null;
    this.store.set(key, value);
    return 'OK';
  }

  async del(...keys: string[]): Promise<number> {
    this.guard();
    let n = 0;
    for (const k of keys) {
      if (this.store.delete(k)) n++;
      if (this.lists.delete(k)) n++;
    }
    return n;
  }

  async lrange(key: string, start: number, stop: number): Promise<string[]> {
    this.guard();
    const list = this.lists.get(key) ?? [];
    return list.slice(start, stop === -1 ? undefined : stop + 1);
  }

  async ping(): Promise<string> {
    this.guard();
    return 'PONG';
  }

  on(): this {
    return this;
  }

  multi(): RedisChain {
    const ops: (() => void)[] = [];
    const chain: RedisChain = {
      lpush: (k, v) => {
        ops.push(() => this.lists.set(k, [v, ...(this.lists.get(k) ?? [])]));
        return chain;
      },
      ltrim: (k, a, b) => {
        ops.push(() => this.lists.set(k, (this.lists.get(k) ?? []).slice(a, b + 1)));
        return chain;
      },
      expire: () => chain,
      exec: async () => {
        this.guard();
        ops.forEach((op) => op());
        return [];
      },
    };
    return chain;
  }
}

export const fakeRedis = new FakeRedis();

// ---------------------------------------------------------------------------
// Faux HTTP (Evolution API + fournisseurs de paiement)
// ---------------------------------------------------------------------------

export interface SentMessage {
  /** Destinataire (numéro). */
  to: string;
  /** Texte envoyé (texte, légende, message de boutons ou titre de liste). */
  text: string;
  /** Route Evolution appelée (/message/sendText/…). */
  path: string;
  payload: Record<string, unknown>;
}

export class FakeHttp {
  /** Messages WhatsApp réellement « envoyés » par le sender. */
  readonly sent: SentMessage[] = [];
  /** Appels directs `axios.post/get` (CinetPay, PawaPay…). */
  readonly providerPosts: { url: string; body: unknown }[] = [];
  readonly providerGets: { url: string }[] = [];
  /** Réponses programmées pour les fournisseurs (par fragment d'URL). */
  private readonly providerHandlers: { match: string; handler: (body: unknown) => unknown }[] = [];
  /** Si vrai, le prochain envoi Evolution échoue (réseau). */
  failNextSend = false;

  reset(): void {
    this.sent.length = 0;
    this.providerPosts.length = 0;
    this.providerGets.length = 0;
    this.providerHandlers.length = 0;
    this.failNextSend = false;
  }

  onProvider(match: string, handler: (body: unknown) => unknown): void {
    this.providerHandlers.push({ match, handler });
  }

  /** Appelé par l'instance `axios.create()` du sender. */
  async evolutionPost(path: string, payload: Record<string, unknown>): Promise<{ data: unknown }> {
    if (this.failNextSend) {
      this.failNextSend = false;
      throw new Error('réseau indisponible');
    }
    const text = String(payload.text ?? payload.caption ?? payload.message ?? payload.title ?? '');
    this.sent.push({ to: String(payload.number), text, path, payload });
    return { data: { key: { id: `wamid-${this.sent.length}` } } };
  }

  async providerPost(url: string, body: unknown): Promise<{ data: unknown }> {
    this.providerPosts.push({ url, body });
    return { data: this.resolve(url, body) };
  }

  async providerGet(url: string): Promise<{ data: unknown }> {
    this.providerGets.push({ url });
    return { data: this.resolve(url, undefined) };
  }

  private resolve(url: string, body: unknown): unknown {
    const h = this.providerHandlers.find((x) => url.includes(x.match));
    if (!h) throw new Error(`fakeHttp : aucun fournisseur programmé pour ${url}`);
    return h.handler(body);
  }

  /** Textes envoyés à un numéro, dans l'ordre. */
  textsTo(phone: string): string[] {
    return this.sent.filter((m) => m.to === phone).map((m) => m.text);
  }
}

export const http = new FakeHttp();

// ---------------------------------------------------------------------------
// Utilitaires
// ---------------------------------------------------------------------------

/** Attend qu'une condition soit vraie (le routage tourne en tâche de fond). */
export async function waitFor(condition: () => boolean, label = 'condition', timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor : délai dépassé (${label})`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Laisse les tâches de fond se terminer (file du routeur + microtâches). */
export async function settle(ms = 60): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
