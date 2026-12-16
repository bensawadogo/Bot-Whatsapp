/** @type {import('jest').Config} */
module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  // Charge les variables d'environnement de test AVANT tout import de module
  setupFiles: ['<rootDir>/tests/setup.ts'],
  testMatch: ['**/tests/**/*.test.ts'],
  // Les worktrees d'agents (.kilo/) dupliquent le depot : ne jamais les executer
  // tests/db : vraie base (pnpm run test:db), jamais dans `pnpm test`
  testPathIgnorePatterns: ['/node_modules/', '/\\.kilo/', '/dist/', '/tests/db/'],
  modulePathIgnorePatterns: ['<rootDir>/\\.kilo/', '<rootDir>/dist/'],
  collectCoverageFrom: ['src/**/*.ts'],
  // Plancher anti-régression (mesuré le 22/11/2026 : 94 % lignes / 85 % branches / 91 % fonctions).
  // Volontairement en dessous : il bloque une chute de couverture, pas une fluctuation.
  coverageThreshold: { global: { statements: 88, branches: 78, functions: 85, lines: 88 } },
  // Évite les appels réseau réels pendant les tests
  clearMocks: true,
  // Certains tests importent toute l'application Express : 5 s (défaut) est trop juste sous charge
  testTimeout: 30000,
  // Prisma/Redis sont mockes : parallelisme sur. Diagnostic : pnpm exec jest --detectOpenHandles --runInBand
  maxWorkers: '50%',
};