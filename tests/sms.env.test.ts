/**
 * Relais SMS — variables d'environnement (zod) : désactivé par défaut,
 * valeurs par défaut, et identifiants obligatoires du fournisseur choisi.
 */
const SMS_KEYS = [
  'SMS_FALLBACK_ENABLED',
  'SMS_FALLBACK_DELAY_MINUTES',
  'SMS_FALLBACK_INTERVAL_MINUTES',
  'SMS_FALLBACK_BATCH_SIZE',
  'SMS_FALLBACK_MAX_AGE_HOURS',
  'SMS_PROVIDER',
  'SMS_SENDER_ID',
  'AFRICASTALKING_USERNAME',
  'AFRICASTALKING_API_KEY',
  'AFRICASTALKING_SANDBOX',
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
];

type Config = typeof import('../src/config/env').config;

function loadConfig(env: Record<string, string>): Config {
  const saved = { ...process.env };
  for (const key of SMS_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  try {
    let loaded: Config | undefined;
    jest.isolateModules(() => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loaded = (require('../src/config/env') as { config: Config }).config;
    });
    return loaded as Config;
  } finally {
    process.env = saved;
  }
}

describe('config.sms', () => {
  it('par défaut : relais désactivé, simulation, 4 h de délai', () => {
    const { sms } = loadConfig({});
    expect(sms.provider).toBe('none');
    expect(sms.fallback).toEqual({
      enabled: false,
      delayMinutes: 240,
      intervalMinutes: 5,
      batchSize: 50,
      maxAgeHours: 24,
    });
    expect(sms.africasTalking.sandbox).toBe(false);
  });

  it('lit les réglages ; variables vides = absentes', () => {
    const { sms } = loadConfig({
      SMS_FALLBACK_ENABLED: 'true',
      SMS_FALLBACK_DELAY_MINUTES: '60',
      SMS_FALLBACK_BATCH_SIZE: '10',
      SMS_PROVIDER: 'africastalking',
      SMS_SENDER_ID: '',
      AFRICASTALKING_USERNAME: 'boutique',
      AFRICASTALKING_API_KEY: 'cle',
      AFRICASTALKING_SANDBOX: 'true',
    });
    expect(sms.fallback).toMatchObject({ enabled: true, delayMinutes: 60, batchSize: 10 });
    expect(sms.provider).toBe('africastalking');
    expect(sms.senderId).toBeUndefined();
    expect(sms.africasTalking).toEqual({ username: 'boutique', apiKey: 'cle', sandbox: true });
  });

  it("africastalking sans identifiants → arrêt au démarrage", () => {
    expect(() => loadConfig({ SMS_PROVIDER: 'africastalking', AFRICASTALKING_USERNAME: 'x' })).toThrow(
      /AFRICASTALKING_API_KEY : obligatoire avec SMS_PROVIDER=africastalking/,
    );
  });

  it('twilio sans expéditeur → arrêt au démarrage', () => {
    expect(() =>
      loadConfig({ SMS_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 't' }),
    ).toThrow(/SMS_SENDER_ID : obligatoire avec SMS_PROVIDER=twilio/);
  });

  it('valeurs hors bornes ou fournisseur inconnu → refusés', () => {
    expect(() => loadConfig({ SMS_FALLBACK_DELAY_MINUTES: '0' })).toThrow(/SMS_FALLBACK_DELAY_MINUTES/);
    expect(() => loadConfig({ SMS_FALLBACK_BATCH_SIZE: '501' })).toThrow(/SMS_FALLBACK_BATCH_SIZE/);
    expect(() => loadConfig({ SMS_PROVIDER: 'orange' })).toThrow(/SMS_PROVIDER/);
  });
});
