/**
 * Tests — expiration des commandes Mobile Money abandonnées (order.expiry.ts).
 * Prisma et cancelOrderAndRestock sont mockés.
 */
import { prisma } from '../src/config/database';
import { cancelOrderAndRestock } from '../src/modules/orders/order.service';
import { expireStalePendingOrders, startOrderExpiryJob } from '../src/modules/orders/order.expiry';

jest.mock('../src/config/database', () => ({
  prisma: { order: { findMany: jest.fn(), updateMany: jest.fn() } },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/modules/orders/order.service', () => ({
  cancelOrderAndRestock: jest.fn(),
}));

const findMany = prisma.order.findMany as jest.Mock;
const updateMany = prisma.order.updateMany as jest.Mock;
const cancel = cancelOrderAndRestock as jest.MockedFunction<typeof cancelOrderAndRestock>;

describe('expireStalePendingOrders', () => {
  beforeEach(() => {
    jest.useFakeTimers().setSystemTime(new Date('2026-11-10T12:00:00Z'));
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('ne cible que les commandes Mobile Money PENDING plus vieilles que le seuil', async () => {
    findMany.mockResolvedValue([]);

    await expireStalePendingOrders(60);

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          status: 'PENDING',
          paymentMethod: 'MOBILE_MONEY',
          createdAt: { lt: new Date('2026-11-10T11:00:00Z') },
        },
        take: 100,
      }),
    );
  });

  it('annule chaque commande en ne partant QUE de PENDING (une commande payée entre-temps est intacte)', async () => {
    findMany.mockResolvedValue([{ id: 'o1' }, { id: 'o2' }]);
    cancel.mockResolvedValueOnce(true).mockResolvedValueOnce(false); // o2 payée entre-temps

    await expect(expireStalePendingOrders(60)).resolves.toBe(1);

    expect(cancel).toHaveBeenCalledWith('o1', ['PENDING']);
    expect(cancel).toHaveBeenCalledWith('o2', ['PENDING']);
  });

  it('marque expiredAt UNIQUEMENT sur les commandes réellement annulées par le job (relance n8n)', async () => {
    findMany.mockResolvedValue([{ id: 'o1' }, { id: 'o2' }]);
    cancel.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    updateMany.mockResolvedValue({ count: 1 });

    await expireStalePendingOrders(60);

    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 'o1', status: 'CANCELLED', expiredAt: null },
      data: { expiredAt: new Date('2026-11-10T12:00:00Z') },
    });
  });

  it('un échec du marquage expiredAt ne compte pas la commande comme non expirée', async () => {
    findMany.mockResolvedValue([{ id: 'o1' }]);
    cancel.mockResolvedValueOnce(true);
    updateMany.mockRejectedValueOnce(new Error('db'));

    await expect(expireStalePendingOrders(60)).resolves.toBe(1);
  });

  it('une erreur sur une commande n’interrompt pas le lot', async () => {
    findMany.mockResolvedValue([{ id: 'o1' }, { id: 'o2' }]);
    cancel.mockRejectedValueOnce(new Error('db')).mockResolvedValueOnce(true);

    await expect(expireStalePendingOrders(60)).resolves.toBe(1);
    expect(cancel).toHaveBeenCalledTimes(2);
  });
});

describe('startOrderExpiryJob', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    findMany.mockResolvedValue([]);
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('exécute un passage par intervalle et s’arrête via la fonction retournée', async () => {
    const stop = startOrderExpiryJob(1000, 30);

    await jest.advanceTimersByTimeAsync(3000);
    expect(findMany).toHaveBeenCalledTimes(3);

    stop();
    await jest.advanceTimersByTimeAsync(5000);
    expect(findMany).toHaveBeenCalledTimes(3);
  });

  it('ne lance jamais deux passages en parallèle', async () => {
    let release: (value: Array<{ id: string }>) => void = () => undefined;
    findMany.mockReturnValue(new Promise<Array<{ id: string }>>(resolve => (release = resolve)));

    const stop = startOrderExpiryJob(1000, 30);
    await jest.advanceTimersByTimeAsync(3500); // 3 ticks pendant que le 1er passage tourne
    expect(findMany).toHaveBeenCalledTimes(1);

    release([]);
    stop();
  });
});
