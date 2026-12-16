/**
 * AfriBot — livraison : flux de confirmation CLIENT (REÇU / PROBLÈME).
 */
import { logger } from '../../config/logger';
import { shortRef } from '../../shared/format';
import { redactPhone } from '../../shared/phone';
import { messageSender } from '../../shared/sender';
import { ConversationStateEnum, sessionManager } from '../../shared/session';
import type { AgentModule } from '../agents/agent.module';
import { EscalationReason } from '../agents/agent.types';
import * as orderService from '../orders/order.service';

import * as deliveryService from './delivery.service';
import type { Delivery } from './delivery.types';

const RECEIVED_KEYWORDS = ['reçu', 'recu', 'réception', 'reception', 'bien recu', 'bien reçu'];
const PROBLEM_KEYWORDS = ['problème', 'probleme', 'pb', 'souci', 'litige'];

/** Dernière livraison connue d'un client (feedback / litige). */
async function findLatestDeliveryForCustomer(phone: string): Promise<Delivery | null> {
  const page = await orderService.listOrders({ phoneNumber: phone, limit: 1 });
  const latest = page.orders[0];
  if (!latest) return null;
  return deliveryService.getDeliveryByOrderId(latest.id);
}

/**
 * Traite « REÇU » (clôture propre) ou « PROBLÈME » (escalade agent humain).
 *
 * @returns true si le message a été consommé par ce flux (le router arrête là).
 */
export async function handleCustomerDeliveryFeedback(
  phone: string,
  msg: string,
  agent: Pick<AgentModule, 'escalateToHuman'>,
): Promise<boolean> {
  const normalized = msg.trim().toLowerCase();

  if (RECEIVED_KEYWORDS.includes(normalized)) {
    const delivery = await findLatestDeliveryForCustomer(phone);
    const orderSuffix = delivery ? ' (commande ' + shortRef(delivery.orderId) + ')' : '';
    logger.info(`Client ${redactPhone(phone)} confirme la réception${orderSuffix}`);
    await messageSender.sendText(
      phone,
      '🙏 Merci pour votre confirmation ! À très bientôt.\nTapez *catalogue* pour recommander.',
    );
    await sessionManager.setState(phone, ConversationStateEnum.IDLE);
    return true;
  }

  if (PROBLEM_KEYWORDS.includes(normalized)) {
    const delivery = await findLatestDeliveryForCustomer(phone);
    const orderSuffix = delivery ? ' sur la commande ' + shortRef(delivery.orderId) : '';
    logger.warn(`Problème signalé par ${redactPhone(phone)}${orderSuffix}`);
    await messageSender.sendText(
      phone,
      '😔 Désolé pour ce désagrément. Un agent va vous contacter rapidement.\n' +
        'Vous pouvez aussi taper *humain* à tout moment.',
    );

    // Escalade automatique vers un agent humain (Chatwoot)
    await agent.escalateToHuman(phone, EscalationReason.COMPLAINT);
    return true;
  }

  return false;
}
