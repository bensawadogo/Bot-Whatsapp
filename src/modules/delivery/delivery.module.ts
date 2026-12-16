/**
 * AfriBot — module livraison (MODULE 1).
 *
 * Flux complet via WhatsApp, du côté LIVREUR (numéro séparé) :
 *
 *   commerçant (dashboard) ──assignDelivery──▶ message au livreur
 *   livreur « OUI »  ──▶ PICKED_UP → client : « votre commande est en route »
 *   livreur « NON »  ──▶ FAILED    → alerte commerçant (réassignation manuelle)
 *   livreur « LIVRÉ <ref> » ──▶ DELIVERED → Order PAID + Payment SUCCESS (COD)
 *   client « REÇU »      ──▶ clôture propre
 *   client « PROBLÈME »  ──▶ escalade automatique vers un agent humain
 *
 * Le livreur a son PROPRE flux : le ConversationRouter l'aiguille ici AVANT
 * la machine à états client (voir `isLivreur()`), donc aucun de ces messages
 * ne touche la session Redis du client.
 *
 * Cette classe est la façade publique ; l'implémentation est découpée en
 * fichiers voisins : `delivery.assign.ts` (assignation), `delivery.livreur.ts`
 * (réponses du livreur), `delivery.confirm.ts` (LIVRÉ / COD),
 * `delivery.feedback.ts` (REÇU / PROBLÈME), `delivery.notify.ts` (messages).
 */
import { shortRef } from '../../shared/format';
import { messageSender } from '../../shared/sender';
import { AgentModule } from '../agents/agent.module';

import { assignDelivery } from './delivery.assign';
import { confirmDelivery } from './delivery.confirm';
import { handleCustomerDeliveryFeedback } from './delivery.feedback';
import { handleLivreurResponse } from './delivery.livreur';
import { notifyMerchant } from './delivery.notify';
import * as deliveryService from './delivery.service';
import {
  DELIVERY_STATUS_LABELS,
  DeliveryStatus,
  type AssignDeliveryOptions,
  type Delivery,
} from './delivery.types';

export class DeliveryModule {
  private readonly agent = new AgentModule();

  /**
   * Crée la livraison puis envoie la demande au livreur par WhatsApp.
   *
   * @param orderId Commande à livrer.
   * @param target  Livreur cible : `livreurId` (dashboard) OU `livreurPhone`.
   * @param options Minutes estimées / note interne (facultatif).
   */
  async assignDelivery(
    orderId: string,
    target: { livreurId?: string | undefined; livreurPhone?: string | undefined },
    options: AssignDeliveryOptions = {},
  ): Promise<Delivery | null> {
    return assignDelivery(orderId, target, options);
  }

  /** Point d'entrée unique pour tout message venant d'un numéro de livreur. */
  async handleLivreurResponse(livreurPhone: string, message: string): Promise<void> {
    // `this.confirmDelivery` reste substituable (spy) côté tests.
    await handleLivreurResponse(livreurPhone, message, (phone, orderId) =>
      this.confirmDelivery(phone, orderId),
    );
  }

  /** Le livreur tape « LIVRÉ {orderId} » (ou sa référence courte à 8 caractères). */
  async confirmDelivery(livreurPhone: string, orderId: string): Promise<void> {
    await confirmDelivery(livreurPhone, orderId);
  }

  /**
   * Traite « REÇU » (clôture propre) ou « PROBLÈME » (escalade agent humain).
   *
   * @returns true si le message a été consommé par ce flux (le router arrête là).
   */
  async handleCustomerDeliveryFeedback(phone: string, msg: string): Promise<boolean> {
    return handleCustomerDeliveryFeedback(phone, msg, this.agent);
  }

  /**
   * Change le statut d'une livraison depuis le dashboard et notifie
   * automatiquement le client (et le commerçant en cas d'échec).
   */
  async updateStatusFromDashboard(deliveryId: string, status: DeliveryStatus): Promise<Delivery | null> {
    const delivery = await deliveryService.getDeliveryById(deliveryId);
    if (!delivery) return null;

    // DELIVERED passe par le flux complet (COD → PAID + notifications client)
    if (status === DeliveryStatus.DELIVERED) {
      await this.confirmDelivery(delivery.livreurPhone ?? '', delivery.orderId);
      return deliveryService.getDeliveryById(deliveryId);
    }

    const updated = await deliveryService.updateDeliveryStatus(deliveryId, status, {
      ...(status === DeliveryStatus.FAILED && {
        failureReason: 'Échec signalé depuis le dashboard',
      }),
    });
    if (!updated) return null;

    const ref = shortRef(delivery.orderId);
    const label = DELIVERY_STATUS_LABELS[status];

    // Le client suit l'avancement (PENDING = état purement interne)
    if (status !== DeliveryStatus.PENDING) {
      await messageSender.sendText(delivery.customerPhone, `${label} — commande #${ref}`, {
        smsFallback: 'DELIVERY_UPDATE',
      });
    }
    if (status === DeliveryStatus.FAILED) {
      await notifyMerchant(`⚠️ Livraison #${ref} en échec — intervention manuelle nécessaire.`);
    }

    return updated;
  }
}

/** Instance partagée (routers API + ConversationRouter). */
export const deliveryModule = new DeliveryModule();
