/**
 * Pointe les tests `tests/db` vers les conteneurs de docker-compose.test.yml
 * (après tests/setup.ts, qui fournit les autres variables requises).
 */
const url = process.env.TEST_DATABASE_URL ?? 'postgresql://afribot_test:afribot_test@127.0.0.1:55432/afribot_test';

// Garde-fou : ces tests VIDENT les tables. Jamais autre chose qu'une base de test locale.
if (!/@(127\.0\.0\.1|localhost):\d+\/afribot_test$/.test(url)) {
  throw new Error(`Refus : ${url.replace(/:[^:@/]*@/, ':***@')} n'est pas une base de test locale (.../afribot_test)`);
}

process.env.DATABASE_URL = url;
// Mot de passe aligné sur docker-compose.test.yml et tests/setup.ts (REDIS_PASSWORD)
process.env.REDIS_URL = process.env.TEST_REDIS_URL ?? 'redis://:test-password@127.0.0.1:56379/0';
