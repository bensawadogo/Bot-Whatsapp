# Audit Dette Technique — AfriBot

> Dernier audit : 10/11/2026 — cycle complet (audit multi-agents → correctifs → validation).
> Cet audit **remplace** celui du 06/10/2026, qui concluait « Dette restante : aucune » à tort :
> il n'avait pas détecté les bugs P0 listés ci-dessous (routes webhook imbriquées, `/api/orders` public…).

**Note globale : 8,5/10** (5/10 avant ce cycle). Le socle est sain (typecheck, lint, 1 109 tests), les risques d'argent et de
stock sont fermés. Il reste de la dette de structure (gros fichiers) et quelques durcissements de sécurité, listés plus bas.

## Corrigé dans ce cycle

### P0 — bloquants

| ID | Problème | Correctif |
|----|----------|-----------|
| P0-1 | `webhook.controller.ts` : accolades non fermées → `POST /messages` et `POST /payment` **imbriqués dans le handler GET**. Le code compilait, mais les routes n'existaient qu'après un GET de vérification, et chaque GET empilait des routes (fuite mémoire + déni de service). | Handlers fermés, 3 routes au niveau racine. Test de montage `tests/webhook.routes.mount.test.ts` (ordre des routes, pas de croissance de la pile). |
| P0-2 | `GET /api/orders` et `/api/orders/:id` **sans authentification** : fuite de téléphones, adresses et montants de tous les clients. | `authMiddleware` ajouté ; tests 401 sans token. |
| P0-3 | `env.ts` : regex `\+\?` littérale → `MERCHANT_PHONE` / `MERCHANT_WAVE_NUMBER` **valides refusés, crash au démarrage**. | Regex `^\+?\d{8,15}$`. |
| P0-4 | Commande payée **après annulation** possible (webhook tardif) ; double webhook = double reçu ; annulation sans remise en stock. | Machine d'états unique (`ALLOWED_TRANSITIONS`), transitions atomiques compare-and-set (`transitionOrderStatus`), `cancelOrderAndRestock` transactionnel, `markSuccessIfPending` atomique. Commande annulée + paiement reçu → jamais PAID, alerte commerçant. |
| P0-5 | Montant validé : le **montant du webhook** (falsifiable) était comparé, pas celui du fournisseur. | `verifyPayment()` renvoie `{ ok, status, amount }` ; le montant **du fournisseur** est comparé au montant en base. `refunded` FedaPay n'est plus « encaissé ». |
| P0-6 | Double remboursement concurrent → double remise en stock. | `refundOrder` : transaction interactive + compare-and-set (commande puis paiement). |
| P0-7 | `createOrder` utilisait le `unitPrice` fourni par l'appelant. | Prix et total recalculés depuis `Product.price` ; quantité entière > 0 exigée. |

### P1 — logique métier et conformité

- **Mode B (virement direct)** : Payment PENDING idempotent ; `VALIDER` / `REFUSER` en compare-and-set, référence ≥ 8 caractères.
- **PawaPay** : `depositId` UUID, montant entier en FCFA, vérification serveur.
- **Webhook paiement** : schémas zod par fournisseur (`payment.webhook.ts`), `urlencoded` pour CinetPay, `trust proxy` (les rate-limiters partageaient l'IP du proxy).
- **Rate-limit** : le plafond de 30 req/min sur tout `/webhook` aurait fait perdre des messages clients (Evolution API envoie tout depuis une IP) → limité à `/webhook/payment` ; `/webhook/messages` reste protégé par HMAC.
- **Onboarding** : seul le numéro commerçant peut démarrer/terminer l'onboarding (prise de contrôle par un client fermée).
- **Livraison** : confirmation idempotente, référence par préfixe filtrée en SQL, livraison → DELIVERED atomique.
- **Conformité Meta** : envoi de vrais templates Cloud API (`sendTemplate`), opt-out marketing `STOP` (champ + migration `20261109000000_campaign_optout_fcfa`, accusé de réception, prioritaire sur tout état), destinataires internes (commerçant, numéro de notification, livreurs actifs) dispensés d'opt-in.
- **Stock** : job d'expiration des commandes Mobile Money PENDING (`order.expiry.ts`, 60 min, branché au démarrage hors tests).
- **Webhook GET** : `META_VERIFY_TOKEN` distinct du secret HMAC (repli sur l'ancien pour compatibilité).
- **Montants** : `Delivery.deliveryFee` et champs FCFA restants en `Int` (migration).
- **Jetons masqués (R3)** : `GET/PUT /api/config` renvoient `••••1234` (`shared/secret.mask.ts`) ; un masque renvoyé par le dashboard est ignoré (il n'écrase plus le vrai jeton).
- **Code mort (R8)** : `src/modules/voice/voice.availability.ts` supprimé (aucun import, aucun test ; la feature notes vocales reste au backlog Phase 6).
- **Anti-SSRF (R4)** : `imageUrl` et `logoUrl` n'acceptent que du HTTPS public (`shared/url.guard.ts` : refus de localhost, IP privées/link-local/métadonnées cloud IPv4 et IPv6 — y compris les formes mappées —, hôtes Docker internes, identifiants intégrés, ports non standard).
- **Plafond de session (R5)** : `/api/auth/refresh` conserve la date du login (`authAt`) et refuse au-delà de 7 jours, même avec un token récent.
- **Secret HMAC fuité vers Meta** : `templates.routes.ts` envoyait le secret HMAC du webhook comme jeton de l'API Graph quand aucun jeton n'était configuré ; il utilise maintenant `META_ACCESS_TOKEN` / `META_PHONE_NUMBER_ID`.

### Dette de code

- Scripts de patch jetables à la racine supprimés (`restore.js`, `fix-webhook.js`, `move-imports.js`, `fix_delivery.py`, `fix_import.bat`), `__pycache__` retiré du dépôt et ignoré.
- Helpers uniques : `shared/phone.ts` (normalisation/comparaison/masquage des numéros), `shared/keywords.ts`, `shared/merchant.notifier.ts`, `shortRef()`.
- `conversation.router` : table de dispatch par état + file d'attente **par numéro** (messages d'un même client traités dans l'ordre).
- `campaign.service.ts` éclaté (`campaign.ctwa.ts`, `campaign.quality.ts`, `campaign.targeting.ts`), `delivery.notify.ts`, `delivery.feedback.ts`, `payment.webhook.ts`, `order.expiry.ts`.
- **Découpage des gros fichiers (R7)** : `payment.module.ts` 526 → 280 l. (+ `payment.webhook.handler.ts`, `payment.direct.ts`), `delivery.module.ts` 524 → 116 l. (+ `delivery.assign|livreur|confirm.ts` ; `delivery.notify|feedback.ts` sont désormais réellement utilisés), `order.module.ts` 503 → 63 l. (+ `order.cart|checkout|finalize|flow|messages.ts`), `campaign.service.ts` 450 → 39 l. (façade ; `campaign.lifecycle.ts`, `campaign.dispatch.ts`), `webhook.controller.ts` 298 → 148 l. (+ `webhook.handlers.ts`, `webhook.security.ts`). Refactoring pur : API publique inchangée, aucune assertion de test modifiée.
- **Rétention PII (R9)** : `shared/conversation.retention.ts` efface le TEXTE des messages de plus de `CONVERSATION_TEXT_RETENTION_DAYS` jours (défaut 90, `0` = jamais). Les métadonnées (numéro, sens, date) sont conservées : la preuve d'opt-in Meta, la fenêtre de 24 h et le ciblage des campagnes continuent de fonctionner. Job quotidien branché au démarrage (hors tests), 7 tests.
- **Expiration configurable (R10)** : `ORDER_PENDING_EXPIRY_MINUTES` (défaut 60, minimum 15) remplace la constante en dur.
- **Hygiène (R12)** : `.editorconfig`, règles `eol=lf` dans `.gitattributes`, hook `.githooks/pre-commit` (typecheck + lint) à activer par `npm run hooks:install`.
- **Tests du parcours d'argent (R11, partiel)** : `tests/order.flow.test.ts` (35 tests : panier, adresse, COD, Mobile Money, double appui, échecs d'envoi, annulation) et `tests/campaign.dispatch.test.ts` (24 tests : prise en charge atomique, plafond horaire, STOP, blockRate, pause manuelle).
- **Statuts de messages des campagnes (R6)** : migration additive `20261121000000_campaign_contact_wamid` (colonne `CampaignContact.wamid` nullable + index) ; le sender expose `sendTemplateTracked` / `trySendTextTracked` (identifiant du message extrait de façon tolérante, les anciennes méthodes sont conservées) ; `handleStatusWebhook` est idempotent et monotone (SENT → DELIVERED → READ, compare-and-set dans une transaction, un rejeu ou un statut en retard ne double-compte pas, wamid inconnu ignoré) ; l'événement Evolution `messages.update` est traité après la vérification HMAC. **Non vérifié sur un vrai événement** (voir « Risques résiduels »).
- **Défauts trouvés par les nouveaux tests** : onboarding — saisies `constructor` / `__proto__` acceptées comme heure d'ouverture (désormais refusées) ; `POST /api/onboarding/meta` — `phoneNumberId` non restreint aux chiffres alors qu'il est inséré dans l'URL de l'API Graph (regex `^\d+$`) ; `updateConfig` — une panne Redis après l'écriture en base renvoyait 500 alors que la configuration était enregistrée (désormais cache purgé, succès renvoyé).
- **Couverture (R11)** : de 53,6 % à **94,9 % des lignes** (84,6 % des branches). Nouveaux tests : onboarding (231), routes remboursements / livraison / conformité / catalogue, `agent.module`, `authMiddleware`, ciblage et routes campagnes (102, dont le filtre STOP, `fromMe = false` et la fenêtre 24 h), `config.service`, notificateur, historique, statuts de campagnes. Un seuil minimal est imposé dans `jest.config.js` (75 % lignes / 65 % branches).
- **Webhooks rejoués (nouveau)** : `key.id` était lu mais jamais utilisé — un rejeu d'Evolution / Meta traitait le même message deux fois (double journal, double réponse, étape de conversation avancée deux fois). `shared/webhook.dedupe.ts` réserve l'identifiant dans Redis (`SET NX EX`, 24 h) : le rejeu reçoit `200 { duplicate: true }` sans traitement. Redis indisponible → le message est traité quand même (fail-open) ; échec du traitement → réservation libérée et réponse 500 pour que le fournisseur réessaie. 10 tests (`tests/webhook.dedupe.test.ts`).
- **Numéro Orange Money (nouveau)** : l'onboarding recopiait le numéro Wave dans `orangeNumber` — un client choisissant Orange Money aurait été invité à payer un numéro peut-être non inscrit chez Orange. Seul le numéro Wave est désormais enregistré ; le numéro Orange se renseigne depuis le tableau de bord. **Les commerçants déjà configurés par WhatsApp avant ce correctif ont peut-être un `orangeNumber` identique à leur numéro Wave : à vérifier en base.**
- **Petits défauts (nouveau)** : « annuler ! » / « Cancel. » reconnus pendant la configuration (ponctuation ignorée) ; rembourser une commande inconnue renvoie **404** (`RefundNotFoundError`, sous-classe de `RefundError`) au lieu de 409.
- **Découpage (R7, suite)** : `payment.service.ts` 558 → 34 l. (façade ; `payment.repository.ts`, `payment.verify.ts`, `payment.providers.ts`) et `meta.compliance.ts` 491 → 66 l. (façade ; `meta.content.ts`, `meta.window.ts`, `meta.optout.ts`). API publique et chemins d'import inchangés.
- **Dépendances** : `npm audit fix` (body-parser, follow-redirects, ip-address, qs, sharp) et override `axios` 1.20.0 enfin appliqué à `fedapay` (l'arbre installé gardait 0.28.1 ; le SDK n'utilise que `axios.create`, les intercepteurs et `request()`, compatibles). Vulnérabilités de production : 8 → 1 (voir R13). **Le SDK a été vérifié au chargement (client HTTP créé), pas contre le sandbox FedaPay : faire un paiement de test avant la production.**
- **Tests d'intégration avec mocks aux frontières (nouveau)** : `tests/integration/` (4 fichiers, 69 tests, `npm run test:integration`). Les modules métier sont les VRAIS (contrôleur webhook, routeur, catalogue, panier, commande, paiement, sender, conformité Meta, routes dashboard, JWT) ; seuls PostgreSQL, Redis et HTTP sont remplacés par des fakes en mémoire (`helpers/fakes.ts` : `where`/`orderBy`/`include`, contrainte d'unicité, **transactions avec rollback**, Redis, faux Evolution/CinetPay). Parcours couverts : commande COD ; Mobile Money CinetPay (lien, callback, rejeu, concurrence, fraude au montant, webhook falsifié, API fournisseur en panne, encaissement tardif) ; virement direct VALIDER/REFUSER ; dernier stock disputé ; remboursement ; dialogue dashboard ↔ bot ; santé, CORS, limiteur de débit, 401 sur 15 routes sensibles. **Vérifié par mutation** : supprimer le contrôle du montant ou du stock dans le code fait échouer exactement les tests attendus.
- **Tests unitaires avec mocks (nouveau)** : sender (réessais 5xx/429/timeout, garde-fous Meta, templates), repository / vérification / création des paiements, opt-out marketing, score qualité Meta, tenant, templates, routes stats / templates / administration du catalogue / configuration, clients Redis et Prisma.
- **`src/app.ts` extrait de `index.ts`** : l'application Express (middlewares, routes, erreurs) est maintenant testable sans ouvrir de port ; `index.ts` ne garde que l'écoute, les jobs et l'arrêt propre.
- **JSON mal formé (nouveau, trouvé par l'intégration)** : un corps invalide ou trop gros renvoyait 500 « erreur interne » et une trace d'erreur serveur ; il renvoie maintenant **400** (ou **413** au-delà de 1 Mo), journalisé en simple avertissement.
- Encodage : caractères U+FFFD et BOM supprimés (0 restant dans `src/`, `prisma/`, `tests/`).
- PII : numéros masqués dans les logs du routeur, du module commandes et du contrôleur webhook.
- **Outillage de test** : `jest` exécutait aussi les copies du dépôt dans `.kilo/worktrees/` (tout en double), avec `maxWorkers: 1` et `detectOpenHandles` forcés. Config corrigée : **plus de 5 min → 72 s**.

## Dette restante (honnête)

| ID | Sujet | Sévérité | Détail |
|----|-------|----------|--------|
| R1 | **Exposition nginx** | P1 (déploiement) | **Corrigé et testé sur un vrai nginx** (`npm run test:nginx`) : `nginx -t` OK ; `/evolution/` (sauf le callback Meta `/evolution/webhook/meta`) et l'éditeur `/n8n/` (sauf `/n8n/webhook/`) répondent **403** à une IP non listée dans `nginx/admin-allowlist.conf` et **200** à une IP listée ; les routes publiques et la réécriture des chemins sont vérifiées. **Il faut y ajouter votre IP avant le déploiement**, sinon l'accès à ces deux interfaces est coupé. Si nginx est derrière un autre proxy (Cloudflare, load balancer), il verra l'IP du proxy : il faudra alors `real_ip`. Hypothèse non vérifiée : l'URL de callback configurée chez Meta est bien `/evolution/webhook/meta`. |
| R2 | **Secrets `.env`** | P1 | Le code impose déjà `JWT_SECRET` ≥ 32 caractères et compare le mot de passe via bcrypt ; il **avertit désormais au démarrage en production** si `DASHBOARD_ADMIN_PASSWORD` est en clair (test `tests/auth.password.test.ts`). Reste à faire par le propriétaire (le fichier `.env` n'a pas été ouvert) : un `JWT_SECRET` réellement aléatoire et un hash bcrypt à la place du mot de passe. |
| R7 | Taille des fichiers | P3 | Restent un peu au-dessus de 400 lignes : `guided.onboarding.ts` (~430, une seule machine à états ; `finish` dépend du garde d'autorisation, le sortir créerait un import circulaire) et `delivery.service.ts` (405). Cohérents : à découper seulement si on les modifie. |
| R11 | Tests sur vraie base | Fait | **79 tests sur un vrai PostgreSQL 16 + Redis 7** (`npm run test:db`, conteneurs jetables `docker-compose.test.yml`) : transactions et rollback, course sur le dernier stock, compare-and-set des paiements, contrainte d'unicité, SET NX Redis, parcours bot complet avec webhooks signés, dashboard, statistiques en SQL brut, **ciblage des campagnes** (opt-out STOP, fenêtre 24 h, segments, curseur, 3 000 contacts) et **envoi des campagnes** (prise en charge atomique, aucun double envoi). Les 7 migrations s'appliquent sans dérive avec `schema.prisma`, et la conversion `Float → Int` a été jouée sur des données existantes. **Un défaut réel a été trouvé et corrigé** : `ensureDirectPayment` n'était pas sûr en concurrence (doublons ou violation d'unicité) → verrou de ligne. Les garde-fous du ciblage ont été vérifiés par mutation. Peu couverts en test normal : `index.ts` (écoute HTTP, 0 %), `payment.module.ts` (77 %). |
| R12 | Hygiène | P3 | Hook pré-commit fourni mais **non activé** : lancer `npm run hooks:install`. Les fichiers de travail peuvent encore contenir des fins de ligne CRLF (le dépôt est normalisé en LF à la validation). |
| R13 | `zod` 3 (alerte `npm audit`) | Fait | Migré vers `zod` 4.6.7 (une seule modification : `errorMap` → `error` dans `src/config/env.ts`). `npm audit` : **0 vulnérabilité**. Tous les tests passent, y compris les 79 sur vraie base. |

## Charge estimée résiduelle

R1 + R2 : ~0,5 jour (décisions + configuration). R11 (tests d'intégration sur base réelle) : ~1 jour. R12, R13 : ~0,5 jour.

## Risques résiduels

- Les webhooks paiement sont protégés par `verifyPayment()` (statut **et** montant du fournisseur) + idempotence atomique. Aucun chemin connu ne passe une commande à PAID sans cette vérification, hors validation manuelle du commerçant en mode B.
- Les prix viennent de la base (`Product.price`, `Int` FCFA).
- Toutes les routes `/api` sensibles passent par `authMiddleware` ; `/api/auth/login` a son `loginLimiter`.
- Limite connue de `url.guard.ts` : il filtre le nom d'hôte / l'IP littérale. Un nom DNS public qui résout vers une IP privée (DNS rebinding) n'est pas détecté : il faut en complément un filtre réseau côté Evolution API (voir R1).
- Non retenu : contrôle `iss`/`aud` du JWT (invaliderait tous les tokens pour un gain faible avec un seul secret et un seul commerçant) et compression d'image à l'upload (aucun endpoint d'upload : les images sont des URL).
- **R6 non vérifié en production** : les formes de payload `messages.update` acceptées (`keyId` / `key.id` / `messageId`, statuts `DELIVERY_ACK` / `READ` / …) viennent de la documentation Evolution, et on suppose que l'identifiant renvoyé à l'envoi (`key.id` ou `messages[0].id`) est identique au `keyId` des accusés. Si ce n'est pas le cas, les compteurs « délivré / lu » resteront à zéro (sans erreur). À confirmer avec un vrai événement avant de se fier aux taux ; les messages envoyés avant la migration n'ont pas de `wamid` et ne seront jamais comptés. Les échecs de livraison sont seulement journalisés : `blockRate` n'est alimenté que par les erreurs d'envoi.
- **Non testé en conditions réelles** : l'API Evolution, les API fournisseurs de paiement (CinetPay, FedaPay, PawaPay) et l'envoi WhatsApp réel restent simulés. PostgreSQL, Redis, les migrations et nginx, eux, sont testés pour de vrai (voir R1, R11). Les migrations doivent quand même être jouées sur une **copie de la base de production** avant le déploiement (données réelles, volumes).

## Validation (26/11/2026, après le dernier cycle)

```text
npm run typecheck   → OK (tsc --noEmit, 0 erreur)
npm run lint        → OK (eslint src, 0 erreur)
npx prisma validate → OK ; migrate deploy + migrate diff : 7 migrations, 0 dérive
npm test            → 71 suites, 1 460 tests, 0 échec — couverture 94,2 % instr. / 84,6 % branches / 91,5 % fonctions / 94,9 % lignes
npm run test:db     → 4 suites, 79 tests, 0 échec (PostgreSQL 16 + Redis 7 réels, 2 passages identiques)
npm run test:nginx  → nginx -t OK, allowlist admin (403/200) et routes publiques conformes
npm audit           → 0 vulnérabilité
```
