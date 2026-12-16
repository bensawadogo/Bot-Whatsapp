-- =============================================================================
-- Migration : langue préférée du client (Phase 6 — multilingue, étape 1)
-- - contact_preferences.language : 'fr' | 'mos' (mooré) | 'dyu' (dioula),
--   choisie par le client avec le mot-clé « langue ». NULL = langue par
--   défaut du commerçant.
-- ADDITIVE et sans risque : colonne NULLABLE (lignes existantes inchangées,
-- aucune réécriture de table). Rejouable sans perte.
-- Écrite à la main (équivalent `prisma migrate diff`), compatible PostgreSQL 12+.
-- =============================================================================

-- AlterTable
ALTER TABLE "contact_preferences" ADD COLUMN "language" TEXT;
