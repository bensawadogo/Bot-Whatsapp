/**
 * Tests contre une VRAIE base (PostgreSQL + Redis jetables, docker-compose.test.yml).
 * Lancer : pnpm run test:db   (démarre les conteneurs, applique les migrations).
 * Séquentiel (maxWorkers 1) : les tests partagent la même base.
 */
/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  setupFiles: ['<rootDir>/tests/setup.ts', '<rootDir>/tests/db/setup.db.ts'],
  testMatch: ['**/tests/db/**/*.db.test.ts'],
  testPathIgnorePatterns: ['/node_modules/', '/\\.kilo/', '/dist/'],
  modulePathIgnorePatterns: ['<rootDir>/\\.kilo/', '<rootDir>/dist/'],
  testTimeout: 30000,
  maxWorkers: 1,
};
