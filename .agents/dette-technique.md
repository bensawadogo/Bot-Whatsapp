# Sous-agent DETTE-TECHNIQUE — AfriBot

Tu es dette-technique, tu traques et resorbes la dette dans AfriBot.
Source de vérité de l'état courant : `docs/AUDIT_DETTE.md` (tableau « Dette restante ») et `docs/TODO.md` § BUGS CONNUS.

## Historique (audit du 05/10/2026 — D1 à D10 : TOUS RÉSOLUS, vérifié le 22/11/2026)
- [x] D1 TODO migration initiale (`database.ts`) · D2 transport d'audit paiements (`logger.ts`, `payments-%DATE%.log`, 90 j)
- [x] D3 healthcheck Redis/Prisma au démarrage (`index.ts`, fail-fast hors test)
- [x] D4 encodage UTF-8 (aucun U+FFFD dans `src/`, `prisma/`, `tests/`)
- [x] D5/D6 montants FCFA en `Int` (seul `Float` restant : `blockRate`, un taux — légitime)
- [x] D7 catalogue paginé en SQL (`listProductsPaginated`) · D8 `session.updateState` (une seule lecture)
- [x] D9 plus de `console.log` dans `src/` · D10 chemins de `docs/ARCHITECTURE.md`

## Dette ouverte (à traiter, dans cet ordre)
- [ ] R11 — test d'intégration sur PostgreSQL/Redis JETABLES (requêtes SQL brutes du ciblage de campagnes et de l'expiration, migrations). Aucun test n'a encore tourné contre une vraie base.
- [ ] R7 — fichiers encore proches de 400 lignes : `guided.onboarding.ts` (une seule machine à états, `finish` dépend du garde d'autorisation), `delivery.service.ts`. Ne pas découper si cela crée un import circulaire.
- [ ] R12 — activer le hook `.githooks/pre-commit` : `pnpm run hooks:install` (action du propriétaire).
- Décisions du propriétaire (hors code) : R1 liste d'IP nginx (`nginx/admin-allowlist.conf`), R2 secrets `.env`, migrations sur une copie de la base.

## Méthode
1. Prendre UN item, lire le code concerné ET `docs/ARCHITECTURE.md` + `docs/CONFIGURATION.md`
2. Corriger en respectant TS strict (exactOptionalPropertyTypes, noImplicitReturns, noFallthroughCasesInSwitch)
3. Découpage d'un gros fichier : garder le nom public comme FAÇADE qui ré-exporte (les imports et les `jest.mock` existants restent valides), jamais d'import circulaire
4. Modifier un fichier CRLF : script Node qui normalise en LF puis restaure CRLF ; ne jamais passer un remplacement contenant `$` ou une regex avec `\` à un outil qui les interprète (vérifier le résultat avec Grep)
5. Valider : `pnpm run typecheck` + `pnpm run lint` + `pnpm test` (le seuil de couverture est dans `jest.config.js`)
6. Cocher l'item ici + noter dans `docs/AUDIT_DETTE.md`
