/**
 * Rétention des conversations : seul le TEXTE est effacé, les métadonnées
 * (preuve d'opt-in, fenêtre 24 h) restent.
 */
const mockUpdateMany = jest.fn();

jest.mock('../src/config/database', () => ({
  prisma: { conversationLog: { updateMany: (...a: unknown[]): unknown => mockUpdateMany(...a) } },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import {
  purgeConversationText,
  startConversationRetentionJob,
} from '../src/shared/conversation.retention';

describe('purgeConversationText', () => {
  beforeEach(() => {
    mockUpdateMany.mockReset();
    mockUpdateMany.mockResolvedValue({ count: 3 });
  });

  it('efface uniquement le texte des messages plus vieux que le seuil', async () => {
    const before = Date.now();
    const count = await purgeConversationText(90);

    expect(count).toBe(3);
    const arg = mockUpdateMany.mock.calls[0][0] as {
      where: { createdAt: { lt: Date }; text: { not: null } };
      data: Record<string, unknown>;
    };
    // data = { text: null } : aucune autre colonne (phone, fromMe, createdAt…) n'est touchée
    expect(arg.data).toEqual({ text: null });
    expect(arg.where.text).toEqual({ not: null });
    const cutoff = arg.where.createdAt.lt.getTime();
    expect(cutoff).toBeLessThanOrEqual(before - 90 * 86_400_000 + 1000);
    expect(cutoff).toBeGreaterThan(before - 91 * 86_400_000);
  });

  it.each([0, -5, Number.NaN])('ne fait rien quand la rétention vaut %p (désactivée)', async days => {
    await expect(purgeConversationText(days)).resolves.toBe(0);
    expect(mockUpdateMany).not.toHaveBeenCalled();
  });
});

describe('startConversationRetentionJob', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    mockUpdateMany.mockReset();
    mockUpdateMany.mockResolvedValue({ count: 0 });
  });
  afterEach(() => jest.useRealTimers());

  it('est un no-op quand la rétention est désactivée', () => {
    const stop = startConversationRetentionJob(0);
    jest.advanceTimersByTime(7 * 24 * 3600 * 1000);
    expect(mockUpdateMany).not.toHaveBeenCalled();
    expect(() => stop()).not.toThrow();
  });

  it('purge après le délai initial puis périodiquement, et s’arrête', async () => {
    const stop = startConversationRetentionJob(30, 1000, 100);

    await jest.advanceTimersByTimeAsync(100);
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1000);
    expect(mockUpdateMany.mock.calls.length).toBeGreaterThanOrEqual(2);

    stop();
    const calls = mockUpdateMany.mock.calls.length;
    await jest.advanceTimersByTimeAsync(5000);
    expect(mockUpdateMany).toHaveBeenCalledTimes(calls);
  });

  it('ne lance pas de passage concurrent et survit à une erreur DB', async () => {
    let release: (v: { count: number }) => void = () => undefined;
    mockUpdateMany.mockReturnValueOnce(new Promise(res => (release = res)));
    const stop = startConversationRetentionJob(30, 50, 10);

    await jest.advanceTimersByTimeAsync(200); // plusieurs ticks, 1er passage encore bloqué
    expect(mockUpdateMany).toHaveBeenCalledTimes(1);

    mockUpdateMany.mockRejectedValue(new Error('db down'));
    release({ count: 0 });
    await jest.advanceTimersByTimeAsync(200); // le job continue malgré l'échec
    expect(mockUpdateMany.mock.calls.length).toBeGreaterThan(1);
    stop();
  });
});
