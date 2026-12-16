/**
 * AfriBot — authentification MACHINE des automatisations n8n (/api/n8n/*).
 *
 * POURQUOI une clé dédiée plutôt qu'un JWT du dashboard :
 *  - un JWT dashboard expire (JWT_EXPIRES_IN, session max JWT_MAX_SESSION_DAYS) :
 *    un workflow planifié casserait en silence, ou il faudrait stocker dans n8n
 *    le mot de passe administrateur pour se reconnecter ;
 *  - un JWT dashboard ouvre TOUTE l'API (catalogue, remboursements, config) ;
 *    la clé n8n n'ouvre que /api/n8n/* (rapports, relances, lancement de
 *    campagnes déjà créées au dashboard) ;
 *  - révocation simple : changer AFRIBOT_N8N_API_KEY et la credential n8n.
 *
 * La clé arrive dans l'en-tête `X-AfriBot-Api-Key` (credential n8n « Header
 * Auth »). Comparaison à temps constant : les deux valeurs sont hachées
 * (SHA-256, longueur fixe) puis comparées avec `crypto.timingSafeEqual` —
 * ni le contenu ni la longueur de la clé attendue ne fuient par le temps de
 * réponse. Clé non configurée → 503 : l'intégration est désactivée.
 */
import { createHash, timingSafeEqual } from 'crypto';
import type { NextFunction, Request, RequestHandler, Response } from 'express';

import { config } from '../config/env';
import { logger } from '../config/logger';

/** En-tête HTTP porteur de la clé machine (insensible à la casse côté Express). */
export const N8N_API_KEY_HEADER = 'x-afribot-api-key';

function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

/** Compare deux secrets à temps constant (indépendant de leur longueur). */
export function safeEqualSecret(received: string, expected: string): boolean {
  return timingSafeEqual(sha256(received), sha256(expected));
}

/**
 * Middleware d'authentification n8n. `getExpectedKey` est lu À CHAQUE requête
 * (injectable pour les tests) ; par défaut : AFRIBOT_N8N_API_KEY.
 */
export function n8nAuth(
  getExpectedKey: () => string | undefined = () => config.n8n.inboundApiKey,
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const expected = getExpectedKey();
    if (!expected) {
      res.status(503).json({
        success: false,
        error: 'Intégration n8n désactivée — définir AFRIBOT_N8N_API_KEY côté AfriBot',
      });
      return;
    }

    const header = req.headers[N8N_API_KEY_HEADER];
    const received = typeof header === 'string' ? header : '';
    if (received.length === 0) {
      res.status(401).json({ success: false, error: 'Clé API manquante — en-tête X-AfriBot-Api-Key requis' });
      return;
    }
    if (!safeEqualSecret(received, expected)) {
      logger.warn(`Clé API n8n invalide (${req.method} ${req.path})`);
      res.status(401).json({ success: false, error: 'Clé API invalide' });
      return;
    }
    next();
  };
}
