/**
 * AfriBot — notification WhatsApp du commerçant (source unique).
 *
 * Numéro : `configService.getNotifyPhone()` (numéro dédié du dashboard, sinon
 * MERCHANT_PHONE). Ne lève JAMAIS : un échec d'envoi est loggé, le flux
 * appelant (paiement, webhook) continue.
 */
import { logger } from '../config/logger';
import { configService } from './config.service';
import { messageSender } from './sender';

export interface NotifyMerchantOptions {
  /**
   * true : envoie même si l'interrupteur `notifyMerchantOrders` du dashboard
   * est à false. Réservé aux messages qui exigent une action du commerçant
   * (VALIDER/REFUSER, paiement reçu sur commande annulée…).
   */
  force?: boolean;
}

/** Envoie `text` au commerçant ; log sans throw en cas d'échec. */
export async function notifyMerchant(
  text: string,
  options: NotifyMerchantOptions = {},
): Promise<void> {
  try {
    if (!options.force) {
      const cfg = await configService.getConfig();
      if (cfg.notifyMerchantOrders === false) {
        logger.debug('Notifications commerçant désactivées — message non envoyé');
        return;
      }
    }
    const merchantPhone = await configService.getNotifyPhone();
    if (!merchantPhone) {
      logger.warn(`Aucun numéro commerçant configuré — notification non envoyée : ${text}`);
      return;
    }
    await messageSender.sendText(merchantPhone, text);
  } catch (err) {
    logger.error(`Notification commerçant échouée : ${String(err)}`);
  }
}
