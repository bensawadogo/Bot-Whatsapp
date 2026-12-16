-- Automatisations n8n : relance des commandes abandonnées (au plus une par commande).
-- expiredAt      : annulation AUTOMATIQUE faute de paiement (job d'expiration Mobile Money)
-- followUpSentAt : relance déjà tentée (prise en charge atomique avant l'envoi)
ALTER TABLE "orders" ADD COLUMN "expiredAt" TIMESTAMP(3);
ALTER TABLE "orders" ADD COLUMN "followUpSentAt" TIMESTAMP(3);
