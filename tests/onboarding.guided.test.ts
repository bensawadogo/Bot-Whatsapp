/**
 * Tests — onboarding commerçant GUIDÉ PAR LE BOT (MODULE 4 — chemin B).
 *
 * SÉCURITÉ CRITIQUE : seul le numéro du commerçant (MERCHANT_PHONE) peut
 * démarrer, faire avancer ou terminer l'onboarding. Un client qui y arriverait
 * pourrait remplacer les numéros Wave/Orange et détourner les paiements.
 *
 * Stratégie : session Redis simulée EN MÉMOIRE (aller-retour JSON comme le vrai
 * SessionManager), sender / config.service / delivery.service / tenant mockés.
 * Aucune connexion Prisma, Redis ou HTTP réelle ; on vérifie l'ÉTAT résultant
 * (état de session, brouillon, config écrite) et pas seulement les appels.
 */
import { config } from '../src/config/env';
import { logger } from '../src/config/logger';
import { configService } from '../src/shared/config.service';
import { messageSender } from '../src/shared/sender';
import { ensureMerchant } from '../src/shared/tenant';
import { ConversationStateEnum, sessionManager, type ConversationState } from '../src/shared/session';
import { createLivreur } from '../src/modules/delivery/delivery.service';
import { handle, isOnboardingAuthorized, isOnboardingState, start } from '../src/modules/onboarding/guided.onboarding';

const MERCHANT_PHONE_ENV = '+221770000001';
const MERCHANT = '221770000001';
const CLIENT = '221779999999';

jest.mock('../src/config/env', () => {
  const actual = jest.requireActual<typeof import('../src/config/env')>('../src/config/env');
  return {
    config: {
      ...actual.config,
      merchant: { ...actual.config.merchant, id: 'admin', phone: '+221770000001', timezone: 'Africa/Dakar' },
    },
  };
});
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));
jest.mock('../src/shared/tenant', () => ({
  SINGLE_TENANT_MERCHANT_ID: 'admin',
  ensureMerchant: jest.fn().mockResolvedValue('admin'),
}));
jest.mock('../src/shared/sender', () => ({ messageSender: { sendText: jest.fn().mockResolvedValue(undefined) } }));
jest.mock('../src/shared/config.service', () => ({
  configService: { isConfigured: jest.fn(), updateConfig: jest.fn() },
}));
jest.mock('../src/modules/delivery/delivery.service', () => ({ createLivreur: jest.fn() }));
jest.mock('../src/shared/session', () => {
  // Session Redis simulée : aller-retour JSON (les `undefined` / fonctions disparaissent comme en vrai)
  const store = new Map<string, Record<string, unknown>>();
  const key = (phone: string): string => phone.replace(/@s\.whatsapp\.net$/, '').replace(/\D/g, '');
  const read = (phone: string): Record<string, unknown> =>
    store.get(key(phone)) ?? { phoneNumber: phone, state: 'IDLE', lastActivity: 0 };
  const write = (phone: string, data: Record<string, unknown>): void => {
    store.set(key(phone), JSON.parse(JSON.stringify({ ...data, phoneNumber: phone })) as Record<string, unknown>);
  };
  return {
    ConversationStateEnum: {
      IDLE: 'IDLE',
      BROWSING_CATALOG: 'BROWSING_CATALOG',
      ORDERING: 'ORDERING',
      AWAITING_PAYMENT: 'AWAITING_PAYMENT',
      COMPLETED: 'COMPLETED',
      AGENT_ESCALATION: 'AGENT_ESCALATION',
      ONBOARDING_NAME: 'ONBOARDING_NAME',
      ONBOARDING_HOURS_OPEN: 'ONBOARDING_HOURS_OPEN',
      ONBOARDING_HOURS_CLOSE: 'ONBOARDING_HOURS_CLOSE',
      ONBOARDING_PAYMENT: 'ONBOARDING_PAYMENT',
      ONBOARDING_WAVE: 'ONBOARDING_WAVE',
      ONBOARDING_LIVREUR: 'ONBOARDING_LIVREUR',
      ONBOARDING_LIVREUR_PHONE: 'ONBOARDING_LIVREUR_PHONE',
    },
    sessionManager: {
      __store: store,
      getSession: jest.fn(async (phone: string) => read(phone)),
      updateSession: jest.fn(async (phone: string, data: Record<string, unknown>) => {
        write(phone, { ...read(phone), ...data });
      }),
      setState: jest.fn(async (phone: string, state: string) => {
        write(phone, { ...read(phone), state });
      }),
    },
  };
});

const sender = messageSender as jest.Mocked<typeof messageSender>;
const cfgSvc = configService as jest.Mocked<typeof configService>;
const createLivreurMock = createLivreur as jest.MockedFn<typeof createLivreur>;
const ensureMerchantMock = ensureMerchant as jest.MockedFn<typeof ensureMerchant>;
const warnLog = logger.warn as unknown as jest.Mock;
const sessions = (sessionManager as unknown as { __store: Map<string, Record<string, unknown>> }).__store;

const S = ConversationStateEnum;

/** Session courante (lecture directe du faux Redis). */
function session(phone: string = MERCHANT): ConversationState {
  return (sessions.get(phone.replace(/\D/g, '')) ?? { state: S.IDLE }) as unknown as ConversationState;
}

/** Tous les textes envoyés (destinataire + contenu). */
function sentTexts(): string[] {
  return sender.sendText.mock.calls.map((c) => String(c[1]));
}
function lastText(): string {
  const texts = sentTexts();
  return texts[texts.length - 1] ?? '';
}

/** Le commerçant dit `text` (un message = un appel à handle). */
async function say(text: string, phone: string = MERCHANT): Promise<void> {
  await handle(phone, text);
}

/** Place directement une session (simule un état Redis préexistant, éventuellement forgé). */
function plantSession(phone: string, state: ConversationStateEnum, onboarding: Record<string, unknown> = {}): void {
  sessions.set(phone.replace(/\D/g, ''), { phoneNumber: phone, state, onboarding, lastActivity: 0 });
}

/** Amène le commerçant jusqu'à l'état voulu avec des réponses valides. */
async function advanceTo(target: ConversationStateEnum): Promise<void> {
  const script: Array<[ConversationStateEnum, string]> = [
    [S.ONBOARDING_NAME, 'Boutique Fati'],
    [S.ONBOARDING_HOURS_OPEN, '2'], // 7h
    [S.ONBOARDING_HOURS_CLOSE, '2'], // 18h
    [S.ONBOARDING_PAYMENT, '2'], // direct
    [S.ONBOARDING_WAVE, '22670000000'],
    [S.ONBOARDING_LIVREUR, '1'], // a un livreur
  ];
  await start(MERCHANT);
  for (const [state, answer] of script) {
    if (session().state === target) return;
    expect(session().state).toBe(state);
    await say(answer);
  }
}

beforeEach(() => {
  sessions.clear();
  cfgSvc.isConfigured.mockResolvedValue(false);
  cfgSvc.updateConfig.mockResolvedValue({} as never);
  createLivreurMock.mockImplementation(async (dto) => ({ phone: dto.phone, name: dto.name }) as never);
  (config.merchant as { phone: string | undefined }).phone = MERCHANT_PHONE_ENV;
});

// ---------------------------------------------------------------------------
// Autorisation : SEUL le commerçant
// ---------------------------------------------------------------------------

describe('isOnboardingState', () => {
  it('reconnaît uniquement les états ONBOARDING_*', () => {
    expect(isOnboardingState(S.ONBOARDING_NAME)).toBe(true);
    expect(isOnboardingState(S.ONBOARDING_LIVREUR_PHONE)).toBe(true);
    expect(isOnboardingState(S.IDLE)).toBe(false);
    expect(isOnboardingState(S.AWAITING_PAYMENT)).toBe(false);
  });
});

describe('isOnboardingAuthorized', () => {
  it.each([
    ['numéro nu', '221770000001'],
    ['avec +', '+221770000001'],
    ['avec espaces et tirets', '+221 77-000 00 01'],
    ['JID WhatsApp', '221770000001@s.whatsapp.net'],
  ])('autorise le commerçant (%s)', (_label, phone) => {
    expect(isOnboardingAuthorized(phone)).toBe(true);
  });

  it.each([
    ['autre client', CLIENT],
    ['dernier chiffre différent', '221770000002'],
    ['préfixe du numéro commerçant', '22177000000'],
    ['suffixe seul (sans indicatif)', '770000001'],
    ['numéro commerçant + chiffre', '2217700000011'],
    ['chaîne vide', ''],
    ['espaces', '   '],
    ['lettres', 'admin'],
  ])('refuse : %s', (_label, phone) => {
    expect(isOnboardingAuthorized(phone)).toBe(false);
  });

  it('refuse TOUT LE MONDE quand MERCHANT_PHONE est absent (onboarding WhatsApp désactivé)', () => {
    (config.merchant as { phone: string | undefined }).phone = undefined;
    expect(isOnboardingAuthorized(MERCHANT)).toBe(false);
    expect(isOnboardingAuthorized(CLIENT)).toBe(false);
    expect(isOnboardingAuthorized('')).toBe(false);
  });
});

describe('autorisation — un client ne peut JAMAIS démarrer / avancer / terminer', () => {
  it('start() par un client : refus, aucun état ONBOARDING, aucune écriture de config', async () => {
    await start(CLIENT);

    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(session(CLIENT).onboarding).toBeUndefined();
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(ensureMerchantMock).not.toHaveBeenCalled();
    expect(lastText()).toContain('Seul le numéro du commerçant');
    expect(sender.sendText).toHaveBeenCalledTimes(1);
    expect(sender.sendText.mock.calls[0][0]).toBe(CLIENT);
  });

  it('refus quand le bot est déjà configuré : message neutre, aucune info sur le commerçant', async () => {
    cfgSvc.isConfigured.mockResolvedValue(true);
    await start(CLIENT);

    expect(lastText()).toContain('déjà configuré');
    expect(lastText()).not.toContain(MERCHANT);
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });

  it('start() sans MERCHANT_PHONE : même le « bon » numéro est refusé', async () => {
    (config.merchant as { phone: string | undefined }).phone = undefined;
    await start(MERCHANT);

    expect(session().state).toBe(S.IDLE);
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });

  it('handle("ACTIVER") par un client : refusé comme start()', async () => {
    await handle(CLIENT, 'ACTIVER');

    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(lastText()).toContain('Seul le numéro du commerçant');
  });

  // Session ONBOARDING_* ouverte pour un autre numéro (forgée / héritée d'un ancien MERCHANT_PHONE)
  it.each<[string, ConversationStateEnum, string]>([
    ['nom', S.ONBOARDING_NAME, 'Boutique Pirate'],
    ['heure ouverture', S.ONBOARDING_HOURS_OPEN, '2'],
    ['heure fermeture', S.ONBOARDING_HOURS_CLOSE, '2'],
    ['paiement', S.ONBOARDING_PAYMENT, '2'],
    ['numéro Wave', S.ONBOARDING_WAVE, '22679999999'],
    ['livreur', S.ONBOARDING_LIVREUR, '2'],
    ['téléphone livreur', S.ONBOARDING_LIVREUR_PHONE, '22679999999'],
  ])('session forgée à l’étape %s : le client est expulsé, rien n’est écrit', async (_label, state, input) => {
    plantSession(CLIENT, state, {
      businessName: 'Boutique Pirate',
      openHour: 8,
      closeHour: 20,
      paymentMode: 'DIRECT',
      codEnabled: false,
      waveNumber: '22679999999',
      orangeNumber: '22679999999',
      livreurChoice: 1,
      livreurPhone: '22679999999',
    });

    await handle(CLIENT, input);

    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(session(CLIENT).onboarding).toBeUndefined();
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(ensureMerchantMock).not.toHaveBeenCalled();
    expect(createLivreurMock).not.toHaveBeenCalled();
    // Aucun message ne part vers un numéro autre que le client lui-même
    expect(sender.sendText.mock.calls.every((c) => c[0] === CLIENT)).toBe(true);
  });

  it('un client ne peut pas non plus « annuler » pour contourner : le refus reste un refus', async () => {
    plantSession(CLIENT, S.ONBOARDING_NAME);
    await handle(CLIENT, 'annuler');

    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(lastText()).not.toContain('Configuration annulée');
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });

  it('séquence complète d’attaque d’un client (ACTIVER → nom → paiement direct → son Wave) : zéro écriture', async () => {
    for (const msg of ['ACTIVER', 'Boutique Pirate', '7', '18', '2', '22679999999', '2']) {
      await handle(CLIENT, msg);
    }
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session(CLIENT).state).toBe(S.IDLE);
    expect(session(CLIENT).onboarding).toBeUndefined();
  });

  it('le refus est journalisé SANS exposer le numéro en clair', async () => {
    await start(CLIENT);

    expect(warnLog).toHaveBeenCalledTimes(1);
    const line = String(warnLog.mock.calls[0][0]);
    expect(line).toContain('Onboarding refusé');
    expect(line).not.toContain(CLIENT);
    expect(line).toContain('2217****999');
  });

  it('revérifié à CHAQUE étape : MERCHANT_PHONE change en cours de route → dernière étape refusée', async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    expect(session().state).toBe(S.ONBOARDING_LIVREUR);

    (config.merchant as { phone: string | undefined }).phone = '+221770000555'; // autre commerçant

    await say('2'); // dernière réponse : déclencherait finish()
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
  });

  it('le commerçant ne peut pas être usurpé par un numéro quasi identique (autre pays / chiffre manquant)', async () => {
    await handle('22177000000', 'ACTIVER');
    await handle('33770000001', 'ACTIVER');

    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(session('22177000000').state).toBe(S.IDLE);
  });
});

// ---------------------------------------------------------------------------
// Démarrage / annulation / reprise
// ---------------------------------------------------------------------------

describe('démarrage par le commerçant', () => {
  it.each([MERCHANT, '+221770000001', '221770000001@s.whatsapp.net'])(
    'start(%s) → ONBOARDING_NAME avec brouillon vide + message de bienvenue',
    async (phone) => {
      await start(phone);

      expect(session(phone).state).toBe(S.ONBOARDING_NAME);
      expect(session(phone).onboarding).toEqual({});
      expect(lastText()).toContain('comment s\'appelle votre commerce');
      expect(lastText()).toContain('annuler');
    },
  );

  it('redémarrer (ACTIVER) en plein milieu repart de zéro : ancien brouillon effacé', async () => {
    await advanceTo(S.ONBOARDING_PAYMENT);
    expect(session().onboarding).toMatchObject({ businessName: 'Boutique Fati', openHour: 7, closeHour: 18 });

    await start(MERCHANT);

    expect(session().state).toBe(S.ONBOARDING_NAME);
    expect(session().onboarding).toEqual({});
  });

  it('handle() hors état ONBOARDING (ex. IDLE + « ACTIVER ») démarre le flux', async () => {
    await handle(MERCHANT, 'ACTIVER');
    expect(session().state).toBe(S.ONBOARDING_NAME);
  });
});

describe('abandon / annulation', () => {
  const STEPS: ConversationStateEnum[] = [
    S.ONBOARDING_NAME,
    S.ONBOARDING_HOURS_OPEN,
    S.ONBOARDING_HOURS_CLOSE,
    S.ONBOARDING_PAYMENT,
    S.ONBOARDING_WAVE,
    S.ONBOARDING_LIVREUR,
  ];

  it.each(STEPS)('« annuler » à l’étape %s : retour IDLE, brouillon effacé, aucune config écrite', async (step) => {
    await advanceTo(step);
    expect(session().state).toBe(step);

    await say('annuler');

    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(createLivreurMock).not.toHaveBeenCalled();
    expect(lastText()).toContain('Configuration annulée');
  });

  it.each(['ANNULER', '  Annuler  ', 'cancel', 'CANCEL', 'annuler !', 'Cancel.', '¡annuler!'])('variante « %s » reconnue', async (word) => {
    await advanceTo(S.ONBOARDING_HOURS_OPEN);
    await say(word);
    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
  });

  it('« annuler » n’est jamais pris pour le nom du commerce', async () => {
    await start(MERCHANT);
    await say('annuler');
    expect(session().onboarding).toBeUndefined();
    expect(JSON.stringify(session())).not.toContain('annuler');
  });

  it('annuler au téléphone livreur (étape 5bis) efface aussi le choix livreur déjà saisi', async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    await say('1');
    expect(session().state).toBe(S.ONBOARDING_LIVREUR_PHONE);

    await say('annuler');

    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
    expect(createLivreurMock).not.toHaveBeenCalled();
  });

  it('après annulation, ACTIVER reprend un flux propre (pas de résidu)', async () => {
    await advanceTo(S.ONBOARDING_PAYMENT);
    await say('annuler');
    await say('ACTIVER');

    expect(session().state).toBe(S.ONBOARDING_NAME);
    expect(session().onboarding).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// Étape 1 — nom
// ---------------------------------------------------------------------------

describe('étape nom du commerce', () => {
  beforeEach(async () => {
    await start(MERCHANT);
    sender.sendText.mockClear();
  });

  it.each([
    ['vide', ''],
    ['espaces seuls', '     '],
    ['1 caractère', 'a'],
    ['1 caractère entouré d’espaces', '   b   '],
    ['41 caractères', 'x'.repeat(41)],
    ['très long (500)', 'y'.repeat(500)],
  ])('refuse : %s — reste à l’étape, brouillon inchangé', async (_label, input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_NAME);
    expect(session().onboarding).toEqual({});
    expect(lastText()).toContain('2 à 40');
  });

  it.each([
    ['2 caractères (borne basse)', 'Al', 'Al'],
    ['40 caractères (borne haute)', 'z'.repeat(40), 'z'.repeat(40)],
    ['espaces autour retirés', '   Boutique Fati  ', 'Boutique Fati'],
    ['accents et apostrophe', "Chez Aïcha & Fils", "Chez Aïcha & Fils"],
  ])('accepte : %s', async (_label, input, expected) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_OPEN);
    expect(session().onboarding).toEqual({ businessName: expected });
    expect(lastText()).toContain(`*${expected}*`);
    expect(lastText()).toContain('À quelle heure vous ouvrez');
  });
});

// ---------------------------------------------------------------------------
// Étape 2 — heure d'ouverture
// ---------------------------------------------------------------------------

describe('étape heure d’ouverture', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_HOURS_OPEN);
    sender.sendText.mockClear();
  });

  it.each([
    ['1', 6],
    ['2', 7],
    ['3', 8],
    ['4', 9],
  ])('choix numéroté %s → ouverture à %ih', async (input, hour) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_CLOSE);
    expect(session().onboarding?.openHour).toBe(hour);
    expect(lastText()).toContain(`Ouverture à ${hour}h`);
  });

  it('« 5 » = autre heure : redemande sans avancer ni rien enregistrer', async () => {
    await say('5');

    expect(session().state).toBe(S.ONBOARDING_HOURS_OPEN);
    expect(session().onboarding?.openHour).toBeUndefined();
    expect(lastText()).toContain('0 à 23');
  });

  it.each([
    ['10', 10],
    ['0', 0],
    ['23', 23],
    ['05', 5],
    [' 12 ', 12],
  ])('saisie libre « %s » → %ih', async (input, hour) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_CLOSE);
    expect(session().onboarding?.openHour).toBe(hour);
  });

  it.each([
    ['24 (hors borne)', '24'],
    ['25', '25'],
    ['99', '99'],
    ['négatif', '-1'],
    ['décimal', '8.5'],
    ['avec unité', '7h'],
    ['lettres', 'huit'],
    ['3 chiffres', '100'],
    ['vide', ''],
    ['deux nombres', '7 8'],
    ['injection', "7'; DROP TABLE MerchantConfig;--"],
  ])('refuse : %s — reste à l’étape, aucune valeur enregistrée', async (_label, input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_OPEN);
    expect(session().onboarding?.openHour).toBeUndefined();
    expect(lastText()).toContain('Tapez un chiffre');
  });

  // Régression : le tableau de correspondance héritait de Object.prototype
  it.each(['constructor', '__proto__', 'CONSTRUCTOR', 'Constructor'])(
    'refuse « %s » (noms hérités d’Object.prototype ≠ choix valides)',
    async (input) => {
      await say(input);

      expect(session().state).toBe(S.ONBOARDING_HOURS_OPEN);
      expect(session().onboarding?.openHour).toBeUndefined();
      expect(lastText()).toContain('Tapez un chiffre');
      expect(lastText()).not.toContain('function');
      expect(lastText()).not.toContain('[object');
    },
  );
});

// ---------------------------------------------------------------------------
// Étape 3 — heure de fermeture
// ---------------------------------------------------------------------------

describe('étape heure de fermeture', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_HOURS_CLOSE);
    sender.sendText.mockClear();
  });

  it.each([
    ['1', 17],
    ['2', 18],
    ['3', 19],
    ['4', 20],
  ])('choix numéroté %s → fermeture à %ih', async (input, hour) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_PAYMENT);
    expect(session().onboarding?.closeHour).toBe(hour);
    expect(session().onboarding?.openHour).toBe(7); // l'ouverture précédente est conservée
    expect(lastText()).toContain(`Ouvert de 7h à ${hour}h`);
  });

  it('« 5 » = autre heure : redemande sans avancer', async () => {
    await say('5');

    expect(session().state).toBe(S.ONBOARDING_HOURS_CLOSE);
    expect(session().onboarding?.closeHour).toBeUndefined();
    expect(lastText()).toContain('0 à 24');
  });

  it.each([
    ['21', 21],
    ['0', 0],
    ['24', 24], // minuit = borne haute autorisée à la fermeture
    ['06', 6],
  ])('saisie libre « %s » → %ih', async (input, hour) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_PAYMENT);
    expect(session().onboarding?.closeHour).toBe(hour);
  });

  it.each([
    ['25 (hors borne)', '25'],
    ['99', '99'],
    ['négatif', '-3'],
    ['décimal', '17.5'],
    ['avec unité', '18h'],
    ['lettres', 'tard'],
    ['3 chiffres', '180'],
    ['vide', ''],
  ])('refuse : %s — reste à l’étape, fermeture non enregistrée', async (_label, input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_CLOSE);
    expect(session().onboarding?.closeHour).toBeUndefined();
    expect(lastText()).toContain('Tapez un chiffre');
  });

  it.each(['constructor', '__proto__'])('refuse « %s » (hérité d’Object.prototype)', async (input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_HOURS_CLOSE);
    expect(session().onboarding?.closeHour).toBeUndefined();
    expect(lastText()).not.toContain('function');
  });

  it('plage de nuit (ouvre 22h, ferme 6h) acceptée : géré par isOpenAtHour', async () => {
    await start(MERCHANT);
    await say('Bar de nuit');
    await say('5');
    await say('22');
    await say('5');
    await say('6');

    expect(session().state).toBe(S.ONBOARDING_PAYMENT);
    expect(session().onboarding).toMatchObject({ openHour: 22, closeHour: 6 });
  });
});

// ---------------------------------------------------------------------------
// Étape 4 — mode de paiement
// ---------------------------------------------------------------------------

describe('étape mode de paiement', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_PAYMENT);
    sender.sendText.mockClear();
  });

  it('« 1 » (cash) → COD, cash activé, saute directement à la question livreur', async () => {
    await say('1');

    expect(session().state).toBe(S.ONBOARDING_LIVREUR);
    expect(session().onboarding).toMatchObject({ paymentMode: 'COD', codEnabled: true });
    expect(session().onboarding?.waveNumber).toBeUndefined();
    expect(lastText()).toContain('Voulez-vous un livreur');
  });

  it('« 2 » (Wave/Orange direct) → DIRECT, cash désactivé, demande le numéro Wave', async () => {
    await say('2');

    expect(session().state).toBe(S.ONBOARDING_WAVE);
    expect(session().onboarding).toMatchObject({ paymentMode: 'DIRECT', codEnabled: false });
    expect(lastText()).toContain('numéro Wave');
  });

  it('« 3 » (les deux) → DIRECT avec cash activé, demande le numéro Wave', async () => {
    await say('3');

    expect(session().state).toBe(S.ONBOARDING_WAVE);
    expect(session().onboarding).toMatchObject({ paymentMode: 'DIRECT', codEnabled: true });
  });

  it.each(['0', '4', '9', 'a', '', '11', '1 2', 'cash', 'wave', '1.0', '१'])(
    'refuse « %s » — reste à l’étape, aucun mode enregistré',
    async (input) => {
      await say(input);

      expect(session().state).toBe(S.ONBOARDING_PAYMENT);
      expect(session().onboarding?.paymentMode).toBeUndefined();
      expect(session().onboarding?.codEnabled).toBeUndefined();
      expect(lastText()).toContain('Tapez *1*, *2* ou *3*');
    },
  );
});

// ---------------------------------------------------------------------------
// Étape 4bis — numéro Wave (détournement de paiements si mal validé)
// ---------------------------------------------------------------------------

describe('étape numéro Wave / Orange', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_WAVE);
    sender.sendText.mockClear();
  });

  it.each([
    ['international nu', '22670000000', '22670000000'],
    ['avec +', '+22670000000', '22670000000'],
    ['avec espaces', '+226 70 00 00 00', '22670000000'],
    ['avec tirets', '226-70-00-00-00', '22670000000'],
    ['avec points et parenthèses', '(226).70.00.00.00', '22670000000'],
    ['JID WhatsApp', '22670000000@s.whatsapp.net', '22670000000'],
    ['borne basse (8 chiffres)', '70000000', '70000000'],
    ['borne haute (15 chiffres)', '123456789012345', '123456789012345'],
  ])('accepte : %s → seuls les chiffres sont stockés', async (_label, input, digits) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_LIVREUR);
    expect(session().onboarding?.waveNumber).toBe(digits);
    // Le numéro Wave n'est JAMAIS recopié comme numéro Orange Money
    expect(session().onboarding?.orangeNumber).toBeUndefined();
    expect(lastText()).toContain('Voulez-vous un livreur');
  });

  it.each([
    ['7 chiffres (trop court)', '7000000'],
    ['16 chiffres (trop long)', '1234567890123456'],
    ['vide', ''],
    ['lettres seules', 'wave'],
    ['symboles', '+++---'],
    ['un seul chiffre', '7'],
    ['deux numéros collés (≥ 16 chiffres)', '22670000000 22671111111'],
    ['injection SQL sans assez de chiffres', "1'; DROP TABLE MerchantConfig;--"],
  ])('refuse : %s — reste à l’étape, aucun numéro de paiement enregistré', async (_label, input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_WAVE);
    expect(session().onboarding?.waveNumber).toBeUndefined();
    expect(session().onboarding?.orangeNumber).toBeUndefined();
    expect(lastText()).toContain('ne semble pas correct');
  });

  it('le stockage ne contient JAMAIS autre chose que des chiffres (HTML / texte parasite)', async () => {
    await say('<b>Mon Wave</b> : +226 70 00 00 00 !!');

    expect(session().onboarding?.waveNumber).toMatch(/^\d+$/);
    expect(session().onboarding?.waveNumber).toBe('22670000000');
  });
});

// ---------------------------------------------------------------------------
// Étape 5 — livreur
// ---------------------------------------------------------------------------

describe('étape livreur', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    sender.sendText.mockClear();
  });

  it('« 1 » (a un livreur) → demande son numéro, pas encore de config écrite', async () => {
    await say('1');

    expect(session().state).toBe(S.ONBOARDING_LIVREUR_PHONE);
    expect(session().onboarding?.livreurChoice).toBe(1);
    expect(lastText()).toContain('Numéro WhatsApp de votre livreur');
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });

  it.each(['0', '4', 'oui', '', '11', '2 3'])('refuse « %s » — pas de finalisation', async (input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_LIVREUR);
    expect(session().onboarding?.livreurChoice).toBeUndefined();
    expect(lastText()).toContain('Tapez *1*, *2* ou *3*');
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
  });
});

describe('étape téléphone du livreur', () => {
  beforeEach(async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    await say('1');
    sender.sendText.mockClear();
  });

  it.each([
    ['7000000', '7 chiffres'],
    ['1234567890123456', '16 chiffres'],
    ['', 'vide'],
    ['livreur', 'lettres'],
    ['12-34', 'trop court avec tirets'],
  ])('refuse « %s » (%s) — ni livreur créé ni config écrite', async (input) => {
    await say(input);

    expect(session().state).toBe(S.ONBOARDING_LIVREUR_PHONE);
    expect(session().onboarding?.livreurPhone).toBeUndefined();
    expect(createLivreurMock).not.toHaveBeenCalled();
    expect(cfgSvc.updateConfig).not.toHaveBeenCalled();
    expect(lastText()).toContain('ne semble pas correct');
  });

  it('numéro valide → livreur créé avec les chiffres seulement + message de bienvenue AU LIVREUR', async () => {
    await say('+226 71 11 11 11');

    expect(createLivreurMock).toHaveBeenCalledWith({
      merchantId: 'admin',
      name: 'Livreur Boutique Fati',
      phone: '22671111111',
    });
    const welcome = sender.sendText.mock.calls.find((c) => c[0] === '22671111111');
    expect(welcome).toBeDefined();
    expect(String(welcome?.[1])).toContain('livreur pour Boutique Fati');
    expect(String(welcome?.[1])).toContain('DISPO');
    expect(session().state).toBe(S.IDLE);
  });

  it('livreur déjà enregistré (createLivreur échoue) : non bloquant, config écrite, commerçant prévenu', async () => {
    createLivreurMock.mockRejectedValueOnce(new Error('Unique constraint failed on phone'));

    await say('22671111111');

    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
    expect(sentTexts().some((t) => t.includes('déjà enregistré'))).toBe(true);
    expect(lastText()).toContain('Votre bot est configuré');
    // Aucun message de bienvenue envoyé au (faux) livreur
    expect(sender.sendText.mock.calls.some((c) => c[0] === '22671111111')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Finalisation : écriture de la configuration
// ---------------------------------------------------------------------------

describe('finalisation — écriture de la config', () => {
  it('cash seul, « pas de livraison » : config exacte, pas de livreur, session nettoyée', async () => {
    await start(MERCHANT);
    await say('  Boutique Fati ');
    await say('3'); // 8h
    await say('4'); // 20h
    await say('1'); // cash
    await say('3'); // pas de livraison

    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
    expect(cfgSvc.updateConfig).toHaveBeenCalledWith(
      {
        businessName: 'Boutique Fati',
        openHour: 8,
        closeHour: 20,
        timezone: 'Africa/Dakar',
        paymentMode: 'COD',
        waveNumber: undefined,
        orangeNumber: undefined,
        merchantNotifPhone: MERCHANT,
        deliveryEnabled: false,
        codEnabled: true,
      },
      'admin',
    );
    expect(createLivreurMock).not.toHaveBeenCalled();
    expect(session().state).toBe(S.IDLE);
    expect(session().onboarding).toBeUndefined();
    expect(lastText()).toContain('Votre bot est configuré');
    expect(lastText()).toContain('https://afribot.test/dashboard');
  });

  it('paiement direct + Wave + livreur personnel (choix 2) : numéros enregistrés, livraison activée', async () => {
    await start(MERCHANT);
    await say('Chez Moussa');
    await say('1'); // 6h
    await say('1'); // 17h
    await say('2'); // direct
    await say('+226 70 00 00 00');
    await say('2'); // je livre moi-même

    const [update, merchantId] = cfgSvc.updateConfig.mock.calls[0];
    expect(merchantId).toBe('admin');
    expect(update).toMatchObject({
      businessName: 'Chez Moussa',
      openHour: 6,
      closeHour: 17,
      paymentMode: 'DIRECT',
      codEnabled: false,
      waveNumber: '22670000000',
      deliveryEnabled: true,
    });
    expect(update.orangeNumber).toBeUndefined();
    expect(createLivreurMock).not.toHaveBeenCalled();
  });

  it('paiement « les deux » + livreur : DIRECT, cash gardé, livreur créé, alertes sur le numéro du commerçant', async () => {
    await start(MERCHANT);
    await say('Mixte');
    await say('4'); // 9h
    await say('3'); // 19h
    await say('3'); // les deux
    await say('22670000000');
    await say('1');
    await say('22671111111');

    expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({
      paymentMode: 'DIRECT',
      codEnabled: true,
      waveNumber: '22670000000',
      deliveryEnabled: true,
      merchantNotifPhone: MERCHANT,
    });
    expect(createLivreurMock).toHaveBeenCalledTimes(1);
    expect(session().state).toBe(S.IDLE);
  });

  it('les alertes vont au numéro qui a réellement configuré (jamais à un numéro saisi par le brouillon)', async () => {
    await start('+221770000001');
    for (const m of ['Boutique', '2', '2', '1', '3']) await say(m, '+221770000001');

    expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({ merchantNotifPhone: '+221770000001' });
  });

  it('ensureMerchant() est appelé AVANT updateConfig', async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    await say('2');

    expect(ensureMerchantMock).toHaveBeenCalledTimes(1);
    expect(ensureMerchantMock.mock.invocationCallOrder[0]).toBeLessThan(cfgSvc.updateConfig.mock.invocationCallOrder[0]);
  });

  it('reconfiguration d’un bot déjà configuré : autorisée pour le commerçant, journalisée (warn)', async () => {
    cfgSvc.isConfigured.mockResolvedValue(true);
    await advanceTo(S.ONBOARDING_LIVREUR);
    await say('2');

    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(1);
    expect(warnLog.mock.calls.some((c) => String(c[0]).includes('reconfiguration'))).toBe(true);
  });

  it('première configuration : aucun warn de reconfiguration', async () => {
    await advanceTo(S.ONBOARDING_LIVREUR);
    await say('2');

    expect(warnLog.mock.calls.some((c) => String(c[0]).includes('reconfiguration'))).toBe(false);
  });

  it('échec de l’écriture (base indisponible) : erreur propagée, brouillon conservé pour réessayer, pas de faux « configuré »', async () => {
    cfgSvc.updateConfig.mockRejectedValueOnce(new Error('DB down'));
    await advanceTo(S.ONBOARDING_LIVREUR);
    sender.sendText.mockClear();

    await expect(say('2')).rejects.toThrow('DB down');

    expect(session().state).toBe(S.ONBOARDING_LIVREUR);
    expect(session().onboarding).toMatchObject({ businessName: 'Boutique Fati', livreurChoice: 2 });
    expect(sentTexts().some((t) => t.includes('Votre bot est configuré'))).toBe(false);

    // Réessai : la base est revenue → la config est enfin écrite
    await say('2');
    expect(cfgSvc.updateConfig).toHaveBeenCalledTimes(2);
    expect(session().state).toBe(S.IDLE);
  });

  it('parcours complet : l’ordre des états est exactement celui attendu', async () => {
    const seen: string[] = [];
    await start(MERCHANT);
    seen.push(session().state);
    for (const answer of ['Boutique Fati', '2', '2', '3', '22670000000', '1', '22671111111']) {
      await say(answer);
      seen.push(session().state);
    }

    expect(seen).toEqual([
      S.ONBOARDING_NAME,
      S.ONBOARDING_HOURS_OPEN,
      S.ONBOARDING_HOURS_CLOSE,
      S.ONBOARDING_PAYMENT,
      S.ONBOARDING_WAVE,
      S.ONBOARDING_LIVREUR,
      S.ONBOARDING_LIVREUR_PHONE,
      S.IDLE,
    ]);
  });

  it('entrées invalides au milieu du parcours : le brouillon final ne contient que les valeurs VALIDES', async () => {
    await start(MERCHANT);
    await say('x'); // nom invalide
    await say('Boutique Fati');
    await say('99'); // heure invalide
    await say('2');
    await say('77'); // fermeture invalide
    await say('2');
    await say('9'); // paiement invalide
    await say('2');
    await say('12'); // Wave invalide
    await say('22670000000');
    await say('x'); // livreur invalide
    await say('2');

    expect(cfgSvc.updateConfig.mock.calls[0][0]).toMatchObject({
      businessName: 'Boutique Fati',
      openHour: 7,
      closeHour: 18,
      paymentMode: 'DIRECT',
      waveNumber: '22670000000',
    });
  });
});
