/**
 * Validation des workflows n8n (n8n/workflows/*.json, générés par
 * n8n/generate_n8n_workflows.py) :
 *  - JSON importable par n8n : nœuds complets, noms/ids uniques, UN déclencheur,
 *    connexions par NOM vers des nœuds existants, tous les nœuds atteignables ;
 *  - aucun secret ni envoi direct : seuls des appels HTTP à l'API AfriBot avec la
 *    credential « Header Auth », jamais de nœud Evolution / WhatsApp ;
 *  - chaque URL appelée existe VRAIMENT dans l'application (src/app.ts) : la
 *    route répond 503 (intégration désactivée en test) et non 404.
 *
 * Seuls PostgreSQL, Redis, le logger et HTTP sortant sont simulés.
 */
jest.mock('../src/config/redis', () => require('./integration/helpers/mocks').redisModule);
jest.mock('../src/config/database', () => require('./integration/helpers/mocks').databaseModule);
jest.mock('../src/config/logger', () => require('./integration/helpers/mocks').loggerModule);
jest.mock('axios', () => require('./integration/helpers/mocks').axiosModule);
jest.mock('fedapay', () => require('./integration/helpers/mocks').fedapayModule);

import fs from 'fs';
import path from 'path';
import request from 'supertest';

import { app } from '../src/app';
import { config } from '../src/config/env';

const WORKFLOW_DIR = path.join(__dirname, '..', 'n8n', 'workflows');
const API_BASE = 'http://afribot_app:3001';
const TRIGGER_TYPES = ['n8n-nodes-base.scheduleTrigger', 'n8n-nodes-base.manualTrigger', 'n8n-nodes-base.webhook'];
const ALLOWED_TYPES = [...TRIGGER_TYPES, 'n8n-nodes-base.httpRequest', 'n8n-nodes-base.splitOut'];

interface N8nNode {
  id: unknown;
  name: unknown;
  type: unknown;
  typeVersion: unknown;
  position: unknown;
  parameters: Record<string, unknown>;
  credentials?: Record<string, { id?: unknown; name?: unknown }>;
}

interface N8nWorkflow {
  name: unknown;
  nodes: N8nNode[];
  connections: Record<string, { main?: Array<Array<{ node: string; type: string; index: number }>> }>;
  settings?: Record<string, unknown>;
}

const files = fs
  .readdirSync(WORKFLOW_DIR)
  .filter((f) => f.endsWith('.json'))
  .sort();

const workflows: Array<[string, N8nWorkflow]> = files.map((file) => [
  file,
  JSON.parse(fs.readFileSync(path.join(WORKFLOW_DIR, file), 'utf8')) as N8nWorkflow,
]);

/** Appels HTTP de tous les workflows : [fichier, méthode, chemin avec expressions remplacées]. */
const httpCalls: Array<[string, string, string]> = workflows.flatMap(([file, wf]) =>
  wf.nodes
    .filter((n) => n.type === 'n8n-nodes-base.httpRequest')
    .map((n): [string, string, string] => {
      const url = String(n.parameters.url).replace(/^=/, '');
      return [file, String(n.parameters.method), url.slice(API_BASE.length).replace(/\{\{[^}]*\}\}/g, 'id-test')];
    }),
);

it('les 5 workflows attendus sont présents (et rien d’autre : pas de script .ps1)', () => {
  expect(files).toEqual([
    'workflow-01-daily-report.json',
    'workflow-02-weekly-report.json',
    'workflow-03-followup.json',
    'workflow-04-stock-alert.json',
    'workflow-05-broadcast.json',
  ]);
  expect(fs.readdirSync(WORKFLOW_DIR).filter((f) => !f.endsWith('.json'))).toEqual([]);
});

describe.each(workflows)('%s — structure n8n', (_file, wf) => {
  it('nom, nœuds, connexions, executionOrder v1', () => {
    expect(typeof wf.name).toBe('string');
    expect(String(wf.name)).toMatch(/^AfriBot — /);
    expect(Array.isArray(wf.nodes)).toBe(true);
    expect(wf.nodes.length).toBeGreaterThanOrEqual(2);
    expect(typeof wf.connections).toBe('object');
    expect(wf.settings).toMatchObject({ executionOrder: 'v1' });
  });

  it('chaque nœud est complet (id/nom chaînes uniques, type autorisé, version, position)', () => {
    const ids = new Set<string>();
    const names = new Set<string>();
    for (const node of wf.nodes) {
      expect(typeof node.id).toBe('string');
      expect(typeof node.name).toBe('string');
      expect(ALLOWED_TYPES).toContain(node.type);
      expect(typeof node.typeVersion).toBe('number');
      expect(Array.isArray(node.position) && (node.position as unknown[]).length === 2).toBe(true);
      expect(typeof node.parameters).toBe('object');
      ids.add(String(node.id));
      names.add(String(node.name));
    }
    expect(ids.size).toBe(wf.nodes.length);
    expect(names.size).toBe(wf.nodes.length);
  });

  it('un seul déclencheur, connexions par NOM vers des nœuds existants, tout est atteignable', () => {
    const names = new Set(wf.nodes.map((n) => String(n.name)));
    const triggers = wf.nodes.filter((n) => TRIGGER_TYPES.includes(String(n.type)));
    expect(triggers).toHaveLength(1);

    const edges = new Map<string, string[]>();
    for (const [source, outputs] of Object.entries(wf.connections)) {
      expect(names.has(source)).toBe(true);
      const targets = (outputs.main ?? []).flat().map((link) => {
        expect(link).toMatchObject({ type: 'main', index: 0 });
        expect(names.has(link.node)).toBe(true);
        return link.node;
      });
      edges.set(source, targets);
    }

    const seen = new Set<string>();
    const queue = [String(triggers[0].name)];
    while (queue.length > 0) {
      const current = queue.shift() as string;
      if (seen.has(current)) continue;
      seen.add(current);
      queue.push(...(edges.get(current) ?? []));
    }
    expect([...seen].sort()).toEqual([...names].sort());
  });

  it('déclencheur planifié : expression cron valide (5 champs)', () => {
    const trigger = wf.nodes.find((n) => n.type === 'n8n-nodes-base.scheduleTrigger');
    expect(trigger).toBeDefined();
    const rule = trigger?.parameters.rule as { interval: Array<{ field: string; expression: string }> };
    expect(rule.interval).toHaveLength(1);
    expect(rule.interval[0].field).toBe('cronExpression');
    expect(rule.interval[0].expression.split(' ')).toHaveLength(5);
  });

  it('appels HTTP : API AfriBot /api/n8n/* + credential Header Auth, aucun secret en clair', () => {
    const httpNodes = wf.nodes.filter((n) => n.type === 'n8n-nodes-base.httpRequest');
    expect(httpNodes.length).toBeGreaterThanOrEqual(1);
    for (const node of httpNodes) {
      const url = String(node.parameters.url).replace(/^=/, '');
      expect(url.startsWith(`${API_BASE}/api/n8n/`)).toBe(true);
      expect(['GET', 'POST']).toContain(node.parameters.method);
      expect(node.parameters).toMatchObject({
        authentication: 'genericCredentialType',
        genericAuthType: 'httpHeaderAuth',
      });
      expect(node.credentials).toEqual({ httpHeaderAuth: { id: expect.any(String), name: 'AfriBot API (n8n)' } });
      expect(node.parameters.sendHeaders).toBeUndefined();
    }
    const raw = JSON.stringify(wf);
    expect(raw).not.toMatch(/Bearer|\$env|apikey|evolution/i);
    expect(raw).not.toContain(config.server.jwtSecret);
  });
});

describe('chaque URL appelée par n8n est une route ENREGISTRÉE de l’application', () => {
  it('témoin : une route inexistante sous /api/n8n répond 404', async () => {
    await request(app).get('/api/n8n/nexiste-pas').expect(404);
    await request(app).post('/api/n8n/reports/daily').expect(404); // mauvaise méthode
  });

  it.each(httpCalls)('%s : %s %s', async (_file, method, routePath) => {
    const res = await request(app)[method.toLowerCase() as 'get' | 'post'](routePath);
    expect(res.status).not.toBe(404);
    // En test, AFRIBOT_N8N_API_KEY n'est pas définie : l'intégration est désactivée.
    expect(res.status).toBe(503);
  });
});
