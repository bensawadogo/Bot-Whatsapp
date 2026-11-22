/**
 * Tests — avertissement au démarrage quand le mot de passe admin est stocké
 * en clair dans l'environnement (production uniquement).
 */
const warn = jest.fn();

function loadAuthRoutes(nodeEnv: string, password: string): void {
  jest.isolateModules(() => {
    jest.doMock('../src/config/logger', () => ({
      logger: { warn, info: jest.fn(), error: jest.fn(), debug: jest.fn() },
    }));
    // Config minimale : seuls les champs lus par auth.routes / auth.middleware.
    jest.doMock('../src/config/env', () => ({
      config: {
        server: {
          nodeEnv,
          jwtSecret: 'test-secret-32-caracteres-minimum-ok-1234',
          jwtExpiresIn: '1h',
          jwtMaxSessionDays: 30,
          dashboardAdminEmail: 'admin@afribot.test',
          dashboardAdminPassword: password,
        },
      },
    }));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('../src/routes/api/auth.routes');
  });
}

describe('mot de passe admin du dashboard', () => {
  const BCRYPT_HASH = '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ01234';

  it('avertit en production quand le mot de passe est en clair', () => {
    loadAuthRoutes('production', 'motdepassefort123');

    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain('DASHBOARD_ADMIN_PASSWORD');
    // Le mot de passe lui-même ne doit jamais apparaître dans les logs.
    expect(String(warn.mock.calls[0][0])).not.toContain('motdepassefort123');
  });

  it("n'avertit pas en production quand c'est déjà un hash bcrypt", () => {
    loadAuthRoutes('production', BCRYPT_HASH);

    expect(warn).not.toHaveBeenCalled();
  });

  it("n'avertit pas hors production", () => {
    loadAuthRoutes('development', 'motdepassefort123');

    expect(warn).not.toHaveBeenCalled();
  });
});
