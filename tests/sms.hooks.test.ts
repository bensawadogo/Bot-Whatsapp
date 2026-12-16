/**
 * Relais SMS — points d'accroche :
 *  - sender : `sendText(…, { smsFallback })` enregistre le message parti avec
 *    son wamid ; sans l'option (ou si l'envoi est bloqué) rien n'est enregistré ;
 *  - webhook `messages.update` : un accusé READ (READ / PLAYED) lève l'attente,
 *    les autres statuts non ; une erreur n'empêche pas le traitement campagne ;
 *  - message entrant : le client a vu nos messages → relais annulés.
 */
const mockPost = jest.fn();
const mockRegister = jest.fn();
const mockMarkRead = jest.fn();
const mockCancel = jest.fn();
const mockHandleStatus = jest.fn();
const mockEnforceOptIn = jest.fn();
const mockLogger = { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() };

jest.mock('axios', () => ({
  __esModule: true,
  default: {
    create: (): unknown => ({ post: (...a: unknown[]): unknown => mockPost(...a) }),
    isAxiosError: (): boolean => false,
  },
}));
jest.mock('../src/config/logger', () => ({ logger: mockLogger }));
jest.mock('../src/shared/history', () => ({ history: { append: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/shared/meta.compliance', () => ({
  checkMessageCompliance: jest.fn().mockReturnValue({ valid: true }),
  checkWindowCompliance: jest.fn().mockResolvedValue({ status: 'IN_WINDOW' }),
  isInternalRecipient: jest.fn().mockResolvedValue(false),
  isMarketingOptedOut: jest.fn().mockResolvedValue(false),
  logConversation: jest.fn().mockResolvedValue(undefined),
  enforceOptIn: (...a: unknown[]): unknown => mockEnforceOptIn(...a),
}));
jest.mock('../src/shared/sms/sms.fallback', () => ({
  registerSmsFallback: (...a: unknown[]): unknown => mockRegister(...a),
  markSmsFallbackRead: (...a: unknown[]): unknown => mockMarkRead(...a),
  cancelSmsFallbacks: (...a: unknown[]): unknown => mockCancel(...a),
}));
jest.mock('../src/modules/campaigns/campaign.service', () => ({
  handleCTWAWebhook: jest.fn().mockResolvedValue(undefined),
  handleStatusWebhook: (...a: unknown[]): unknown => mockHandleStatus(...a),
}));
jest.mock('../src/modules/payments/payment.module', () => ({
  PaymentModule: jest.fn().mockImplementation(() => ({ handleWebhook: jest.fn() })),
}));
jest.mock('../src/shared/conversation.router', () => ({
  conversationRouter: { route: jest.fn().mockResolvedValue(undefined) },
}));

import { MessageSender } from '../src/shared/sender';
import { handleIncomingMessage, handleMessageStatusUpdates } from '../src/shared/webhook.handlers';

const PHONE = '221771234567';

beforeEach(() => {
  mockPost.mockReset().mockResolvedValue({ data: { key: { id: 'wamid.OK' } } });
  mockRegister.mockReset().mockResolvedValue(true);
  mockMarkRead.mockReset().mockResolvedValue(true);
  mockCancel.mockReset().mockResolvedValue(0);
  mockHandleStatus.mockReset().mockResolvedValue('UNKNOWN_MESSAGE');
  mockEnforceOptIn.mockReset().mockResolvedValue(true);
});

describe('MessageSender.sendText + smsFallback', () => {
  const sender = new MessageSender();

  it('sans option : envoi inchangé, aucun enregistrement', async () => {
    await sender.sendText(PHONE, 'Bonjour');
    expect(mockPost).toHaveBeenCalledWith('/message/sendText/afribot-test', { number: PHONE, text: 'Bonjour' });
    expect(mockRegister).not.toHaveBeenCalled();
  });

  it('message transactionnel parti → enregistré avec le wamid renvoyé par Evolution', async () => {
    await sender.sendText(PHONE, '✅ Paiement confirmé !', { smsFallback: 'PAYMENT_CONFIRMATION' });
    expect(mockPost).toHaveBeenCalledTimes(1);
    expect(mockRegister).toHaveBeenCalledWith({
      phone: PHONE,
      wamid: 'wamid.OK',
      text: '✅ Paiement confirmé !',
      kind: 'PAYMENT_CONFIRMATION',
    });
  });

  it("réponse sans identifiant → l'enregistrement reçoit wamid undefined (il l'ignorera)", async () => {
    mockPost.mockResolvedValue({ data: {} });
    await sender.sendText(PHONE, 'x', { smsFallback: 'ORDER_CONFIRMATION' });
    expect(mockRegister).toHaveBeenCalledWith(expect.objectContaining({ wamid: undefined, kind: 'ORDER_CONFIRMATION' }));
  });

  it('envoi bloqué par un garde-fou Meta (pas d’opt-in) → rien à relayer', async () => {
    mockEnforceOptIn.mockResolvedValue(false);
    await sender.sendText(PHONE, 'x', { smsFallback: 'DELIVERY_UPDATE' });
    expect(mockPost).not.toHaveBeenCalled();
    expect(mockRegister).not.toHaveBeenCalled();
  });

  it("échec d'envoi WhatsApp → l'erreur remonte comme avant, rien n'est enregistré", async () => {
    mockPost.mockRejectedValue(new Error('400'));
    await expect(sender.sendText(PHONE, 'x', { smsFallback: 'ORDER_CONFIRMATION' })).rejects.toThrow('400');
    expect(mockRegister).not.toHaveBeenCalled();
  });
});

describe('handleMessageStatusUpdates → relais SMS', () => {
  it('READ (READ / PLAYED) → attente levée, en plus du traitement campagne', async () => {
    await handleMessageStatusUpdates([{ messageId: 'wamid.R', status: 'READ' }]);
    expect(mockHandleStatus).toHaveBeenCalledWith({ messageId: 'wamid.R', status: 'READ' });
    expect(mockMarkRead).toHaveBeenCalledWith('wamid.R');
  });

  it('SENT / DELIVERED / FAILED → pas de « lu »', async () => {
    await handleMessageStatusUpdates([
      { messageId: 'a', status: 'SENT' },
      { messageId: 'b', status: 'DELIVERED' },
      { messageId: 'c', status: 'FAILED' },
    ]);
    expect(mockMarkRead).not.toHaveBeenCalled();
    expect(mockHandleStatus).toHaveBeenCalledTimes(3);
  });

  it('une erreur campagne n’empêche pas le « lu » SMS, et inversement — jamais d’exception', async () => {
    mockHandleStatus.mockRejectedValueOnce(new Error('campagne KO'));
    mockMarkRead.mockRejectedValueOnce(new Error('sms KO'));

    await expect(
      handleMessageStatusUpdates([
        { messageId: 'x', status: 'READ' },
        { messageId: 'y', status: 'READ' },
      ]),
    ).resolves.toBeUndefined();

    expect(mockMarkRead).toHaveBeenCalledWith('x');
    expect(mockMarkRead).toHaveBeenCalledWith('y');
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Lecture non appliquée au relais SMS'));
  });
});

describe('handleIncomingMessage → relais SMS', () => {
  it('le client écrit → ses relais en attente (messages antérieurs) sont annulés', async () => {
    const before = Date.now();
    await handleIncomingMessage({}, { phone: PHONE, text: 'merci', type: 'conversation' });

    expect(mockCancel).toHaveBeenCalledWith(PHONE, 'le client a répondu sur WhatsApp', { before: expect.any(Date) });
    const { before: cutoff } = mockCancel.mock.calls[0][2] as { before: Date };
    expect(cutoff.getTime()).toBeGreaterThanOrEqual(before);
  });

  it("une erreur d'annulation est journalisée sans bloquer le routage", async () => {
    mockCancel.mockRejectedValueOnce(new Error('base KO'));
    await expect(
      handleIncomingMessage({}, { phone: PHONE, text: 'merci', type: 'conversation' }),
    ).resolves.toBeUndefined();
    await new Promise((resolve) => setImmediate(resolve));
    expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('Annulation des relais SMS impossible'));
  });
});
