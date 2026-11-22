/**
 * Tests — notifyMerchant : interrupteur dashboard, option `force`, numéro
 * absent, et garantie « ne throw jamais » (le flux paiement/webhook continue).
 */
import { configService } from '../src/shared/config.service';
import { messageSender } from '../src/shared/sender';
import { notifyMerchant } from '../src/shared/merchant.notifier';

jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() },
}));
jest.mock('../src/shared/config.service', () => ({
  configService: { getConfig: jest.fn(), getNotifyPhone: jest.fn() },
}));
jest.mock('../src/shared/sender', () => ({
  messageSender: { sendText: jest.fn() },
}));

const cfgMock = configService as unknown as { getConfig: jest.Mock; getNotifyPhone: jest.Mock };
const sendText = messageSender.sendText as jest.Mock;

beforeEach(() => {
  cfgMock.getConfig.mockReset();
  cfgMock.getNotifyPhone.mockReset();
  sendText.mockReset();
  cfgMock.getConfig.mockResolvedValue({ notifyMerchantOrders: true });
  cfgMock.getNotifyPhone.mockResolvedValue('221771234567');
  sendText.mockResolvedValue(undefined);
});

describe('notifyMerchant', () => {
  it('envoie le texte au numéro de notification quand l’interrupteur est actif', async () => {
    await notifyMerchant('Nouvelle commande');

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith('221771234567', 'Nouvelle commande');
  });

  it('interrupteur notifyMerchantOrders=false : rien n’est envoyé (et le numéro n’est même pas résolu)', async () => {
    cfgMock.getConfig.mockResolvedValue({ notifyMerchantOrders: false });

    await notifyMerchant('Nouvelle commande');

    expect(sendText).not.toHaveBeenCalled();
    expect(cfgMock.getNotifyPhone).not.toHaveBeenCalled();
  });

  it('force=true : envoie malgré l’interrupteur à false, sans même lire la config', async () => {
    cfgMock.getConfig.mockResolvedValue({ notifyMerchantOrders: false });

    await notifyMerchant('VALIDER ou REFUSER ?', { force: true });

    expect(cfgMock.getConfig).not.toHaveBeenCalled();
    expect(sendText).toHaveBeenCalledWith('221771234567', 'VALIDER ou REFUSER ?');
  });

  it('force=false explicite se comporte comme l’absence d’option (interrupteur respecté)', async () => {
    cfgMock.getConfig.mockResolvedValue({ notifyMerchantOrders: false });

    await notifyMerchant('info', { force: false });

    expect(sendText).not.toHaveBeenCalled();
  });

  it('numéro absent (null) : aucun envoi et aucune exception', async () => {
    cfgMock.getNotifyPhone.mockResolvedValue(null);

    await expect(notifyMerchant('Nouvelle commande')).resolves.toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('numéro absent même avec force=true : aucun envoi', async () => {
    cfgMock.getNotifyPhone.mockResolvedValue(null);

    await expect(notifyMerchant('urgent', { force: true })).resolves.toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('échec d’envoi WhatsApp : loggé, ne throw pas (le flux appelant continue)', async () => {
    sendText.mockRejectedValue(new Error('Cloud API 500'));

    await expect(notifyMerchant('Paiement reçu')).resolves.toBeUndefined();
  });

  it('échec de lecture de la config : ne throw pas et n’envoie rien', async () => {
    cfgMock.getConfig.mockRejectedValue(new Error('config illisible'));

    await expect(notifyMerchant('x')).resolves.toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();
  });

  it('échec de résolution du numéro : ne throw pas', async () => {
    cfgMock.getNotifyPhone.mockRejectedValue(new Error('boom'));

    await expect(notifyMerchant('x', { force: true })).resolves.toBeUndefined();
    expect(sendText).not.toHaveBeenCalled();
  });
});
