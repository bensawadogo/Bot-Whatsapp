# TODO — AfriBot Backlog

Ce fichier est le backlog de référence du projet AfriBot. Chaque tâche est suffisamment précise pour être confiée directement à une IA de code ou à un développeur, sans contexte supplémentaire.

## Légende des statuts

- `[ ]` À faire
- `[~]` En cours
- `[x]` Terminé
- `[!]` Bloquant (doit être fait avant les autres)

## PHASE 0 — Fondations (Semaine 1) [PRIORITÉ ABSOLUE]

### Infrastructure Docker

- [x] [!] Créer `docker-compose.yml` avec les services : `evolution-api`, `postgres`, `redis`, `afribot`, `nginx` (+ chatwoot-rails, chatwoot-sidekiq)
- [x] [!] Créer `.env.example` avec toutes les variables documentées
- [x] [!] Configurer Evolution API en mode Cloud API Meta uniquement (variable `INTEGRATION=WHATSAPP-BUSINESS`)
- [x] [!] Configurer Nginx reverse proxy avec SSL
- [x] Créer un script d'installation automatique (`install.sh`)
- [ ] Tester la connexion Evolution API → Meta Cloud API

### Base Node.js/TypeScript

- [x] [!] Initialiser le projet Node.js 20 + TypeScript strict
- [x] [!] Installer et configurer ESLint + Prettier — ESLint migré en flat config v9 (`eslint.config.js`, scripts `eslint src`) [AJOUT 16/09]
- [x] [!] Créer la structure des dossiers `src/`
- [x] [!] Configurer Prisma ORM et le schéma de base de données
- [x] [!] Créer les migrations Prisma initiales
- [x] Configurer Jest pour les tests unitaires

### Webhook & Sessions

- [x] [!] Créer le `WebhookController` (réception des messages depuis Evolution API)
- [x] [!] Créer le `SessionManager` (Redis, TTL 30 minutes)
- [x] [!] Créer la machine à états `ConversationRouter`
- [x] [!] Créer le module `Sender` (envoi des messages via Evolution API)
- [ ] Tester la réception et l'envoi d'un message simple
- [x] Ajouter GET /webhook — vérification initiale Meta (hub.challenge) [AJOUT 11/09]
- [ ] Valider les formats de payload du Sender contre l'instance Evolution API réelle [AJOUT 11/09]

## PHASE 1 — Catalogue & Commandes (Semaine 2)

### Module Catalogue

- [x] Créer le schéma Prisma `Product` (id, nom, prix, stock, photos, catégorie, actif)
- [x] API REST catalogue — **lecture** : `GET /api/catalog` (liste paginée `?page&limit&q`) + `GET /api/catalog/:id` (détail), service `listProductsPaginated` (pagination SQL), monté sur `/api` dans `index.ts`
- [x] API REST catalogue — **écriture** : Create/Update/Delete produits — `src/routes/api/catalog.admin.routes.ts` : `POST /api/catalog`, `PUT /api/catalog/:id`, `PATCH /api/catalog/:id/stock`, `DELETE /api/catalog/:id` (soft delete), protégés JWT dashboard + UI web (`public/dashboard/index.html`)
- [x] Créer la réponse catalogue WhatsApp (liste avec numéros)
- [x] Créer la réponse détail produit (photo + prix + stock)
- [x] Gérer la recherche produit par mot-clé dans WhatsApp
- [x] Optimiser la taille des images (< 100 Ko pour 2G/3G) — `src/shared/images.ts` : sharp (EXIF rotate, resize max 1024 px, JPEG mozjpeg qualité dégressive 80→40) + 3 tests unitaires

### Module Commandes

- [x] Créer le schéma Prisma `Order` + `OrderItem`
- [x] Implémenter le flow de commande conversationnel : sélection produit → quantité → adresse → récap → confirmation
- [x] Gérer le panier (ajout, suppression, modification) — session `cart` : ajout avec fusion de quantité, « retirer N », « modifier N Q » (avec re-vérification stock), « vider », « annuler »
- [x] Gérer les commandes cash on delivery (COD)
- [x] Envoyer le récapitulatif de commande au client
- [x] Notifier le commerçant pour chaque nouvelle commande

## PHASE 2 — Paiements Mobile Money (Semaine 3)

### Module Paiement

- [ ] Créer un compte CinetPay (ou FedaPay selon le pays) — démarche commerciale (hors code) ; la config est déjà câblée (`CINETPAY_SITE_ID` / `CINETPAY_API_KEY` / `CINETPAY_NOTIFY_URL`)
- [x] Intégrer l'API CinetPay (génération de lien de paiement) — `payment.service.ts` : `createCinetPayLink()` (API checkout v2 `api-checkout.cinetpay.com/v2/payment` via axios, `transaction_id` = commande+uuid, persisté en PENDING avant envoi du lien)
- [x] Gérer les webhooks de confirmation de paiement — `POST /webhook/payment` (`webhook.controller.ts`) → `PaymentModule.handleWebhook()` : détection fournisseur (CinetPay `cpm_*` / FedaPay `event transaction.*`), **re-vérification auprès du fournisseur** (`verifyPayment()` — anti-webhook falsifié), paiement → SUCCESS + commande → PAID
- [x] Gérer les paiements Wave (Sénégal, Côte d'Ivoire, Burkina Faso) — via CinetPay `channels: 'ALL'` (Wave = canal Mobile Money de CinetPay, aucun code spécifique requis)
- [x] Gérer les paiements Orange Money (17 pays d'Afrique) — via CinetPay `channels: 'ALL'` (aucun code spécifique requis)
- [x] Gérer les paiements MTN Mobile Money — via CinetPay `channels: 'ALL'` (aucun code spécifique requis)
- [x] Gérer les paiements Moov Money — via CinetPay `channels: 'ALL'` (aucun code spécifique requis)
- [x] Envoyer le reçu de paiement au client (PDF ou texte formaté) — texte formaté dans `handleWebhook()` (`🧾 Reçu — Commande #xxxx` + total + statut PAYÉE) ;  PDF = Phase 4 (workflow n8n)
- [x] Envoyer la notification commerçant (paiement reçu + montant) — `notifyMerchant()` (`merchantNotifPhone` s'il est configuré, sinon `MERCHANT_PHONE` du .env ; log de repli si absent) appelé à l'initiation ET à la confirmation
- [x] Gérer les paiements échoués (retry, message d'erreur clair) — `PaymentModule.handle()` : « relancer » / « réessayer » / « payer » re-génère le lien ; erreurs d'initiation → message clair + repli « aide » ; `cancelPaymentAndOrder()` sur « annuler »
- [x] Gérer les remboursements — `src/modules/payments/refund.service.ts` : `refundOrder()` (transactionnel : paiement REFUNDED + commande CANCELLED + **remise en stock** atomique), `isRefundable()`, idempotent ; API dashboard protégée JWT `POST /api/refunds/:id` + `GET /api/refunds/:id/refundable` (`refunds.routes.ts`) ; ⚠️ l'appel fournisseur reste **manuel** (CinetPay v2 et SDK FedaPay 1.x n'exposent pas d'API refund — le service retourne le `transactionId` à valider dans le back-office marchand)

## PHASE 3 — Support Humain & Chatwoot (Semaine 4)

### Module Escalade

- [x] Installer et configurer Chatwoot (self-hosted)
- [x] Connecter Evolution API → Chatwoot (via AfriBot : module agent + webhook)
- [x] Implémenter la détection de blocage (3 tentatives = escalade)
- [x] Implémenter la commande "humain" ou "aide" → escalade
- [x] Gérer la reprise de main agent → retour bot (`resolveEscalation()`)
- [x] Envoyer l'historique de conversation à l'agent (historique Redis)

## PHASE 4 — Automatisations n8n (Semaine 5)

### Workflows n8n

- [~] Installer et configurer n8n (self-hosted) — service `n8n` dans `docker-compose.yml` ; **reste** : déployer, créer la credential « AfriBot API (n8n) », importer et activer les workflows (`n8n/README.md`)
- [x] API des automatisations `/api/n8n/*` (`src/routes/api/n8n.routes.ts`) — clé machine dédiée `AFRIBOT_N8N_API_KEY` (en-tête `X-AfriBot-Api-Key`, comparaison à temps constant, désactivée si vide) plutôt qu'un JWT dashboard ; tout envoi WhatsApp passe par AfriBot (garde-fous Meta), n8n ne parle plus à Evolution API [AJOUT 15/12]
- [x] Créer le workflow de rapport journalier commerçant (ventes, commandes) — `workflow-01-daily-report.json` → `POST /api/n8n/reports/daily/send`
- [x] Créer le workflow d'alerte stock bas (< seuil configurable) — `workflow-04-stock-alert.json` → `POST /api/n8n/stock/low/alert` (`LOW_STOCK_THRESHOLD` / `?threshold=`, même alerte non répétée sous 24 h)
- [x] Créer le workflow de relance client si commande abandonnée (24h) — `workflow-03-followup.json` ; Mobile Money jamais payée (PENDING ou annulée par expiration, colonne `expiredAt`), une seule relance (`followUpSentAt`), STOP et clients revenus exclus, service dans la fenêtre 24 h sinon template MARKETING approuvé (`N8N_FOLLOWUP_TEMPLATE_NAME`)
- [ ] Faire approuver par Meta le template de relance (`n8n/README.md`) et renseigner `N8N_FOLLOWUP_TEMPLATE_NAME`
- [x] Créer le workflow de broadcast promotions aux clients opt-in — `workflow-05-broadcast.json` lance les campagnes DRAFT planifiées (`scheduledAt`) via le moteur de campagnes (opt-in, STOP, fenêtre/template, plafond horaire, blockRate) ; la reprise d'une campagne en pause reste manuelle (dashboard)
- [~] Créer le workflow de rapport hebdomadaire PDF — `workflow-02-weekly-report.json` envoie un rapport **texte** (totaux 7 jours, meilleur jour, détail) ; **reste** le rendu PDF
- [x] Générateur unique des workflows (`n8n/generate_n8n_workflows.py`, `--check`) + test de validation (`tests/n8n.workflows.test.ts` : structure n8n, credential, chaque URL appelée existe dans l'API) ; scripts `build-0x.ps1` supprimés [AJOUT 15/12]

## PHASE 5 — Dashboard & SaaS (Semaine 6-7)

### Dashboard commerçant

- [ ] Créer l'interface web de gestion du catalogue (ajout/modification/suppression)
- [ ] Créer l'interface web de suivi des commandes — **backend fait** : `GET /api/orders` (liste paginée `?page&limit&status&phone`) + `GET /api/orders/:id`, `listOrders` (pagination SQL, filtres statut/numéro) + 6 tests ; **reste l'UI web** (avec JWT Phase 5)
- [ ] Créer l'interface web de statistiques (messages, commandes, revenus)
- [ ] Créer l'interface web de configuration du bot (menus, messages)

### Mode SaaS multi-clients

- [ ] Concevoir le système de tenants (un serveur = plusieurs commerçants)
- [ ] Implémenter l'isolation des données par commerçant
- [ ] Implémenter la facturation automatique (Stripe ou CinetPay)
- [ ] Créer l'onboarding nouveau commerçant en self-service

## PHASE 6 — Optimisations Afrique (Continu)

- [ ] Ajouter le support multilingue : français, wolof, dioula, mooré, haoussa
- [ ] Implémenter le fallback SMS si WhatsApp non lu après 4h
- [ ] Implémenter des messages ultra-légers (texte brut si 2G détectée)
- [ ] Implémenter un mode hors-ligne partiel (queue Redis si serveur instable)
- [x] Ajouter le support des horaires commerçant (message "fermé" automatique) — `src/shared/businessHours.ts` : `isShopOpen()` (timezone IANA `MERCHANT_TIMEZONE`, plage nuit supportée 22h→6h), hook dans ConversationRouter à l'état IDLE (les flows engagés ne sont jamais coupés), `MERCHANT_OPEN_HOUR/CLOSE_HOUR` validés (ensemble ou rien) + 7 tests

## BUGS CONNUS

> Dernier audit : 10/11/2026 (remplace celui du 06/10/2026, qui concluait à tort « aucune dette »).
> Tableau complet, dette restante et risques : `docs/AUDIT_DETTE.md`.
> Validation : typecheck OK · lint OK · 71 suites / 1 459 tests OK · couverture 94,9 % lignes.

### Corrigés (10/11/2026)

- [x] P0 Routes `POST /webhook/messages` et `/payment` imbriquées dans le handler GET (webhook.controller.ts) — corrigé + `tests/webhook.routes.mount.test.ts`.
- [x] P0 `GET /api/orders` et `/api/orders/:id` publics (fuite données clients) — `authMiddleware` + tests 401.
- [x] P0 Regex `MERCHANT_PHONE` / `MERCHANT_WAVE_NUMBER` (`\+\?` littéral) → crash au démarrage — corrigé.
- [x] P0 Commande PAID après annulation, double reçu, annulation sans remise en stock — machine d'états + compare-and-set (`order.service.ts`).
- [x] P0 Montant du webhook utilisé au lieu du montant fournisseur — `verifyPayment()` → `{ ok, status, amount }`.
- [x] P0 Double remboursement concurrent — `refundOrder` transactionnel + compare-and-set.
- [x] P0 `createOrder` faisait confiance au prix client — recalcul depuis `Product.price`.
- [x] P1 Mode B (VALIDER/REFUSER), PawaPay (UUID, montant entier), zod par fournisseur, `trust proxy`, rate-limit limité à `/webhook/payment`.
- [x] P1 Onboarding : prise de contrôle par un non-commerçant — corrigé.
- [x] P1 Conformité Meta : templates Cloud API réels, opt-out `STOP` (+ migration), destinataires internes.
- [x] P1 Job d'expiration des commandes Mobile Money PENDING (libère le stock).
- [x] P1 `META_VERIFY_TOKEN` distinct du secret HMAC pour `GET /webhook`.
- [x] Dette : scripts de patch à la racine supprimés, `shared/phone.ts`, `shared/keywords.ts`, `shared/merchant.notifier.ts`, découpage campagnes/livraison, encodage U+FFFD/BOM, PII masquée dans les logs.
- [x] R3 Jetons Meta/PawaPay masqués dans `/api/config` (+ masque ignoré au PUT) · R4 `imageUrl`/`logoUrl` https public uniquement (anti-SSRF) · R5 plafond de session absolu 7 j sur `/refresh` · secret HMAC webhook plus envoyé à l'API Graph.
- [x] R8 Code mort `voice.availability.ts` supprimé (la feature notes vocales reste au backlog Phase 6).
- [x] R7 Gros fichiers découpés (`payment.module` 526→280, `delivery.module` 524→116, `order.module` 503→63, `campaign.service` 450→39, `webhook.controller` 298→148) — refactoring pur, API inchangée.
- [x] R9 Rétention : texte des messages effacé après `CONVERSATION_TEXT_RETENTION_DAYS` (défaut 90 j), opt-in conservé · R10 expiration configurable `ORDER_PENDING_EXPIRY_MINUTES` (défaut 60, min 15).
- [x] R12 `.editorconfig`, `eol=lf` dans `.gitattributes`, hook `.githooks/pre-commit` (à activer : `npm run hooks:install`).
- [x] Tests : parcours de commande complet (35) et envoi de campagnes (24) ; couverture 53,6 % → 65,9 %.
- [x] R6 Statuts de messages des campagnes : `wamid` stocké à l'envoi (migration additive `20261121000000_campaign_contact_wamid`), `handleStatusWebhook` idempotent/monotone, événement Evolution `messages.update` traité après HMAC. **À confirmer sur un vrai événement Evolution** (format du payload et égalité `keyId` = identifiant renvoyé à l'envoi).
- [x] Défauts corrigés grâce aux nouveaux tests : onboarding (`constructor`/`__proto__` acceptés comme heure), `phoneNumberId` non numérique inséré dans l'URL Graph, `updateConfig` renvoyait 500 si seul Redis tombait.
- [x] R11 Couverture 53,6 % → 81,2 % (onboarding, routes remboursements/livraison/conformité/catalogue/campagnes, ciblage, config, agent.module, authMiddleware) ; seuil minimal imposé dans `jest.config.js`.
- [x] Outillage : jest exécutait les copies `.kilo/worktrees/` en double (> 5 min → 72 s).

### À faire (par priorité)

- [ ] **R1 (P1, déploiement)** La config nginx est **validée sur un vrai nginx** (`npm run test:nginx` : syntaxe, 403 pour une IP inconnue, 200 pour une IP listée, routes publiques OK). **Avant déploiement** : ajouter votre IP dans `nginx/admin-allowlist.conf`, recharger nginx, vérifier que le callback Meta est bien `/evolution/webhook/meta`, puis tester la réception d'un message. `/chatwoot/` reste public. Derrière Cloudflare/un load balancer : configurer `real_ip`.
- [ ] **R2 (P1)** Vérifier `.env` : `JWT_SECRET` long et aléatoire ; mot de passe admin dashboard = **hash bcrypt**. *À faire par le propriétaire.*
- [x] **Migrations** : les 7 migrations s'appliquent sur un vrai PostgreSQL sans dérive avec `schema.prisma` ; la conversion `Float → Int` a été jouée sur des données existantes (arrondi au pair de PostgreSQL). *Reste à rejouer sur une copie de la base de production.*
- [x] R11 Tests sur vraie base : `npm run test:db` (79 tests, PostgreSQL 16 + Redis 7 jetables) ; défaut `ensureDirectPayment` (concurrence) trouvé et corrigé ; R13 `zod` 4 migré, `npm audit` à 0.
- [ ] **Après déploiement** : relever un vrai événement `messages.update` d'Evolution et vérifier que `wamid` et `keyId` coïncident (sinon les compteurs délivré/lu restent à 0).
- [ ] R7 (P3) Fichiers restants > 400 lignes (`payment.service`, `meta.compliance`, `guided.onboarding`, `delivery.service`) : à découper seulement lors d'une modification.
- [ ] R12 (P3) Activer le hook (`npm run hooks:install`) ; mettre à jour `.agents/dette-technique.md`.

## NOTES TECHNIQUES

- Toujours activer `INTEGRATION=WHATSAPP-BUSINESS` dans Evolution API
- Ne JAMAIS activer Baileys en production
- Redis TTL sessions = 1800 secondes (30 minutes)
- Taille max image catalogue = 100 Ko (optimisation 2G)
- Toujours vérifier la signature du webhook avant traitement

## DORKING & FORKS — Découvertes & tâches (09/11/2026)

> Résultats détaillés dans `docs/RESEARCH.md` (AfriBot vs Meta, réalités africaines, forks recommandés).

### Tâches découvertes (à intégrer dans les phases)

- [ ] [Phase 1] Évaluer les **Single Product Messages / Catalog API** natifs WhatsApp en complément du catalogue Prisma (détail produit natif)
- [ ] [Phase 1] Évaluer les **WhatsApp Flows** natifs pour le formulaire d'adresse (alternative au flow maison)
- [ ] [Phase 2] Règle de coût pricing 2025 : JAMAIS de template dans le flow conversationnel (gratuit en CSW 24h) ; récap/reçus = utility templates gratuits dans CSW
- [ ] [Phase 2] Activer les **volume tiers** utility/authentication pour réduire les coûts
- [ ] [Phase 4] Router les broadcasts via **CTWA + FEP 72h** (messages gratuits) avant d'utiliser des templates marketing payants
- [ ] [Phase 6] **GAP réalités africaines : notes vocales** — réception `type:audio` + transcription + réponse vocale (usage massif des commerçants)
- [ ] [Phase 5] Surveiller la politique **"AI Providers"** Meta (en vigueur 16/02/2026) : impact tarifaire si AfriBot héberge des bots IA pour des tiers
- [ ] Étudier les forks : `Secreto31126/whatsapp-api-js` (TS MIT actif, fork n°1), `fbsamples/whatsapp-api-examples` (officiel Meta), `david-lev/pywa` (patterns Flows), `Forgemind-git/ForgeChat` (fair-code → patterns seulement), `CinetPay/cinetpay-seamless|js` (MIT, prod TS) + `fedapay/fedapay-node` (MIT) ; ⚠️ NE PAS utiliser `WhatsApp/WhatsApp-Nodejs-SDK` (ARCHIVÉ par Meta) ni `CinetPay/cinetpay-mcp` (sans licence)
- [ ] NE PAS fork les userbots Baileys (`Venocyber-md`, `BotsApp`, `venom`, `whatsmeow`) — risque de ban (voir NOTES TECHNIQUES)
