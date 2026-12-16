-- =============================================================================
-- Migration : relais SMS des messages WhatsApp transactionnels non lus
-- - sms_fallbacks : un message transactionnel (commande, paiement, livraison)
--   en attente d'accusé « lu » ; le job envoie au plus UN SMS par message.
-- ADDITIVE et sans risque : nouvelle table, aucune table existante modifiée.
-- Écrite à la main (équivalent `prisma migrate diff`), compatible PostgreSQL 12+.
-- =============================================================================

-- CreateTable
CREATE TABLE "sms_fallbacks" (
    "id" TEXT NOT NULL,
    "phone" TEXT NOT NULL,
    "wamid" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "smsText" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "readAt" TIMESTAMP(3),
    "claimedAt" TIMESTAMP(3),
    "smsSentAt" TIMESTAMP(3),
    "smsProviderId" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "nextAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "sms_fallbacks_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "sms_fallbacks_wamid_key" ON "sms_fallbacks"("wamid");

-- CreateIndex
CREATE INDEX "sms_fallbacks_status_sentAt_idx" ON "sms_fallbacks"("status", "sentAt");

-- CreateIndex
CREATE INDEX "sms_fallbacks_phone_status_idx" ON "sms_fallbacks"("phone", "status");
