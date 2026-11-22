-- =============================================================================
-- Migration : conformité Meta campagnes + montant FCFA entier
-- - merchant_configs.deliveryFee : DOUBLE PRECISION -> INTEGER (FCFA, pas de centimes)
-- - contact_preferences : opt-out marketing (mot-clé STOP / ARRÊT / DÉSABONNER)
-- - campaigns.metaTemplateName / metaTemplateLanguage : template Meta APPROUVÉ
--   (sans lui, une campagne ne peut cibler que des contacts dans la fenêtre 24 h)
-- Écrite à la main (équivalent `prisma migrate diff`), compatible PostgreSQL 12+.
-- =============================================================================

-- AlterColumn : frais de livraison en FCFA entier (valeurs existantes arrondies)
ALTER TABLE "merchant_configs" ALTER COLUMN "deliveryFee" TYPE INTEGER USING ROUND("deliveryFee")::INTEGER;
ALTER TABLE "merchant_configs" ALTER COLUMN "deliveryFee" SET DEFAULT 0;

-- CreateTable : préférences de contact (opt-out marketing)
CREATE TABLE "contact_preferences" (
    "phone" TEXT NOT NULL,
    "marketingOptOutAt" TIMESTAMP(3),
    "optOutKeyword" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "contact_preferences_pkey" PRIMARY KEY ("phone")
);

-- CreateIndex
CREATE INDEX "contact_preferences_marketingOptOutAt_idx" ON "contact_preferences"("marketingOptOutAt");

-- AlterTable : template Meta approuvé (nom exact côté WhatsApp Manager)
ALTER TABLE "campaigns" ADD COLUMN "metaTemplateName" TEXT;
ALTER TABLE "campaigns" ADD COLUMN "metaTemplateLanguage" TEXT NOT NULL DEFAULT 'fr';
