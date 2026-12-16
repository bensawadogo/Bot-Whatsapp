# Automatisations n8n — AfriBot (Phase 4)

Cinq workflows prêts à importer dans un n8n **auto-hébergé** (service `n8n` du
`docker-compose.yml`). n8n ne fait que **planifier** et **appeler l'API
AfriBot** (`/api/n8n/*`) : il ne parle jamais à Evolution API et ne reçoit
jamais la liste des numéros clients. Tout message WhatsApp part d'AfriBot,
qui applique les garde-fous Meta (opt-in, STOP, fenêtre 24 h, templates
approuvés, plafond horaire, blockRate).

| Fichier | Planification | Appel AfriBot | Effet |
|---|---|---|---|
| `workflow-01-daily-report.json` | tous les jours 21:00 | `POST /api/n8n/reports/daily/send` | rapport du jour au commerçant |
| `workflow-02-weekly-report.json` | lundi 08:00 | `POST /api/n8n/reports/weekly/send` | rapport 7 jours au commerçant |
| `workflow-03-followup.json` | toutes les heures 09:00-19:00 | `GET /api/n8n/orders/abandoned` puis `POST /api/n8n/orders/{id}/follow-up` (1 toutes les 3 s) | relance des commandes Mobile Money non payées depuis ≥ 24 h (au plus une par commande) |
| `workflow-04-stock-alert.json` | toutes les 2 h 08:00-20:00 | `POST /api/n8n/stock/low/alert` | alerte stock bas (seuil `LOW_STOCK_THRESHOLD`, même alerte jamais répétée sous 24 h) |
| `workflow-05-broadcast.json` | toutes les 15 min | `GET /api/n8n/campaigns/due` puis `POST /api/n8n/campaigns/{id}/launch` | lance les campagnes BROADCAST/REACTIVATION **créées et planifiées au dashboard** |

Les heures suivent le fuseau de l'instance n8n (`GENERIC_TIMEZONE`, déjà réglé
sur `MERCHANT_TIMEZONE` dans le docker-compose).

## 1. Côté AfriBot

```bash
# Clé machine partagée AfriBot ↔ n8n (≥ 32 caractères)
openssl rand -hex 32
```

Dans le `.env` d'AfriBot :

| Variable | Rôle |
|---|---|
| `AFRIBOT_N8N_API_KEY` | Clé attendue dans l'en-tête `X-AfriBot-Api-Key`. **Vide = intégration désactivée** (toutes les routes `/api/n8n/*` répondent 503). |
| `LOW_STOCK_THRESHOLD` | Seuil de l'alerte stock bas (défaut 5 ; `?threshold=` le surcharge). |
| `N8N_FOLLOWUP_TEMPLATE_NAME` | Template Meta **approuvé**, catégorie MARKETING, pour relancer HORS fenêtre 24 h. Absent → seules les commandes dont le client a écrit il y a moins de 24 h sont relancées (message de service). |
| `N8N_FOLLOWUP_TEMPLATE_LANGUAGE` | Langue du template (défaut `fr`). |

Puis redémarrer AfriBot et appliquer la migration (`npm run db:deploy`) : elle
ajoute `orders.expiredAt` (annulation automatique faute de paiement) et
`orders.followUpSentAt` (relance déjà faite).

### Pourquoi une clé dédiée et pas le JWT du dashboard

* un JWT dashboard expire (`JWT_EXPIRES_IN`, session max `JWT_MAX_SESSION_DAYS`) :
  un workflow planifié casserait, ou il faudrait confier à n8n le mot de passe
  administrateur ;
* un JWT ouvre **toute** l'API (catalogue, remboursements, configuration) ; la
  clé n8n n'ouvre que `/api/n8n/*` ;
* révocation immédiate : changer `AFRIBOT_N8N_API_KEY` (et la credential n8n).

La clé est comparée à temps constant (`crypto.timingSafeEqual` sur des
empreintes SHA-256). Un JWT présenté sur `/api/n8n/*` est refusé (401).

### Template de relance (hors fenêtre 24 h)

Une relance de panier est un message **MARKETING** pour Meta. Soumettre dans
WhatsApp Manager un template (exemple) :

```
Nom       : relance_commande_afribot
Catégorie : MARKETING     Langue : fr
Corps     : Bonjour, votre commande {{1}} de {{2}} FCFA n'a pas été finalisée.
            Répondez « catalogue » pour la reprendre. Répondez STOP pour ne plus
            recevoir ces messages.
Exemple   : {{1}} = #a1b2c3d4   {{2}} = 12500
```

Une fois approuvé : `N8N_FOLLOWUP_TEMPLATE_NAME=relance_commande_afribot`.

## 2. Côté n8n

1. **Credential** : *Credentials → New → Header Auth*
   * nom : `AfriBot API (n8n)` (exactement — les workflows la référencent par ce nom)
   * Name : `X-AfriBot-Api-Key`
   * Value : la valeur de `AFRIBOT_N8N_API_KEY`
2. **Import** : *Workflows → Import from File* pour chacun des 5 fichiers de
   `n8n/workflows/`. Ouvrir chaque nœud HTTP et vérifier que la credential
   `AfriBot API (n8n)` est bien sélectionnée (n8n peut demander de la
   re-sélectionner après import).
3. **Tester** chaque workflow avec *Execute workflow* avant de l'activer
   (les envois de rapports partent réellement vers le numéro commerçant).
4. **Activer** les workflows voulus.

Aucune autre credential n'est nécessaire : n8n n'a plus besoin de la clé
Evolution API ni du mot de passe du dashboard.

## 3. URL de l'API

Les workflows appellent `http://afribot_app:3001` (conteneur AfriBot du même
réseau Docker). Si n8n tourne ailleurs :

```bash
python3 n8n/generate_n8n_workflows.py --api-url https://tonbot.com --output-dir /tmp/workflows
```

puis importer les fichiers de `/tmp/workflows` (ne pas committer cette variante).

## 4. Modifier les workflows

`n8n/generate_n8n_workflows.py` est la **source unique** des fichiers JSON
(il remplace les anciens scripts `build-0x.ps1`). Après modification :

```bash
python3 n8n/generate_n8n_workflows.py          # régénère n8n/workflows/
python3 n8n/generate_n8n_workflows.py --check  # vérifie que les JSON committés sont à jour
npx jest tests/n8n.workflows.test.ts           # structure + chaque URL appelée existe dans l'API
```

## 5. Ce que fait AfriBot à chaque appel

* **Relance** : commande Mobile Money jamais payée (PENDING, ou annulée par le
  job d'expiration — jamais une annulation du client/commerçant), âgée de 24 h
  à 7 jours, jamais relancée, client non désinscrit (STOP) et n'ayant pas
  recommandé depuis. Fenêtre 24 h ouverte → message de service ; fermée →
  template approuvé ou rien. Réservation atomique avant l'envoi.
* **Broadcast** : seules les campagnes `DRAFT` avec `scheduledAt` échu sont
  lancées, via le moteur de campagnes (opt-in strict, STOP exclus, template hors
  fenêtre, plafond horaire, blockRate). Une campagne en pause (manuelle, qualité,
  blockRate ou fin de lot horaire) se reprend **depuis le dashboard** : n8n ne
  lève jamais un garde-fou anti-ban. `GET /api/n8n/broadcast/audience`
  renvoie seulement le **nombre** de contacts éligibles.
* **Rapports / alertes** : envoyés au numéro de notification du dashboard
  (sinon `MERCHANT_PHONE`) ; 503 si aucun numéro n'est configuré.
