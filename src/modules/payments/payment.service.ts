/**
 * AfriBot — service paiements (façade).
 *
 * Point d'entrée UNIQUE du module paiements : les consommateurs importent
 * toujours `payment.service`, l'implémentation est répartie en trois fichiers.
 *
 *   payment.providers.ts  création des liens/dépôts CinetPay, FedaPay, PawaPay
 *   payment.verify.ts     re-vérification statut + montant auprès du fournisseur
 *   payment.repository.ts accès `prisma.payment` (CAS PENDING → SUCCESS/FAILED…)
 *
 * Sécurité : on ne fait JAMAIS confiance au webhook fournisseur seul —
 * `verifyPayment()` est obligatoire avant de marquer un paiement SUCCESS.
 */
export {
  redactId,
  createPaymentRecord,
  updatePaymentStatus,
  findPaymentByTransactionId,
  findPendingByOrder,
  hasSuccessfulPayment,
  findSuccessfulPaymentForOrder,
  markSuccessIfPending,
  markFailedIfPending,
  failPendingForOrder,
  setPaymentMetadata,
  ensureDirectPayment,
  settleCODPayment,
} from './payment.repository';
export { verifyPayment, type ProviderVerification } from './payment.verify';
export {
  createCinetPayLink,
  createFedaPayLink,
  isPawaPayEnabled,
  createPawaPayDeposit,
} from './payment.providers';
