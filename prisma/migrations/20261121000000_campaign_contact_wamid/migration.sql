-- =============================================================================
-- Migration : statuts de messages des campagnes (accusés Meta délivré / lu)
-- - campaign_contacts.wamid : identifiant du message WhatsApp renvoyé par
--   Evolution à l'envoi, pour rattacher les événements `messages.update`.
-- ADDITIVE et sans risque : colonne NULLABLE (lignes existantes inchangées,
-- aucune réécriture de table) + index non unique. Rejouable sans perte.
-- Écrite à la main (équivalent `prisma migrate diff`), compatible PostgreSQL 12+.
-- =============================================================================

-- AlterTable
ALTER TABLE "campaign_contacts" ADD COLUMN "wamid" TEXT;

-- CreateIndex
CREATE INDEX "campaign_contacts_wamid_idx" ON "campaign_contacts"("wamid");
