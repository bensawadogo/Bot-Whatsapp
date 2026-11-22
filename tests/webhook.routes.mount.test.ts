/**
 * Non-régression P0 — les 3 routes webhook doivent être déclarées au
 * chargement du module (et non imbriquées dans un autre handler).
 *
 * Bug réel corrigé : `POST /messages` et `POST /payment` étaient déclarées à
 * l'intérieur du handler `GET /` (accolade non fermée). Elles répondaient 404
 * au démarrage, puis s'empilaient à chaque GET refusé (fuite mémoire,
 * traitements dupliqués). Ce test charge un routeur neuf, sans aucun GET préalable.
 */
import express from 'express';
import request from 'supertest';

jest.mock('../src/modules/payments/payment.module', () => ({
  PaymentModule: jest.fn().mockImplementation(() => ({ handleWebhook: jest.fn().mockResolvedValue(undefined) })),
}));

import { webhookRouter } from '../src/shared/webhook.controller';

interface Layer {
  route?: { path: string; methods: Record<string, boolean> };
}

describe('webhookRouter — montage des routes', () => {
  it('déclare exactement GET /, POST /messages et POST /payment au chargement', () => {
    const routes = (webhookRouter.stack as unknown as Layer[])
      .filter((l) => l.route)
      .map((l) => `${Object.keys(l.route?.methods ?? {}).join(',')} ${l.route?.path ?? ''}`)
      .sort();
    expect(routes).toEqual(['get /', 'post /messages', 'post /payment']);
  });

  it('POST /webhook/payment répond 200 sans GET préalable', async () => {
    const app = express();
    app.use(express.json());
    app.use('/webhook', webhookRouter);
    await request(app).post('/webhook/payment').send({ cpm_trans_id: 'x' }).expect(200);
  });

  it('un GET refusé n’ajoute aucune route', async () => {
    const app = express();
    app.use('/webhook', webhookRouter);
    const before = webhookRouter.stack.length;
    await request(app).get('/webhook?hub.mode=x&hub.verify_token=bad').expect(403);
    await request(app).get('/webhook?hub.mode=x&hub.verify_token=bad').expect(403);
    expect(webhookRouter.stack.length).toBe(before);
  });
});
