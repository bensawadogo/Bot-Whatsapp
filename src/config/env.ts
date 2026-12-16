/**
 * AfriBot — chargement et validation des variables d'environnement.
 *
 * Toutes les variables sont validées avec Zod au démarrage : si une variable
 * obligatoire manque ou est invalide, le processus s'arrête avec une erreur
 * explicite (fail-fast) plutôt que de planter plus tard au runtime.
 *
 * Voir docs/CONFIGURATION.md pour la description complète de chaque variable.
 */
import { z } from "zod";

// ---------------------------------------------------------------------------
// Schémas de validation par thème
// ---------------------------------------------------------------------------

const serverSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
  PORT: z.coerce.number().int().positive().default(3001),
  APP_URL: z.string().url({ message: "APP_URL doit être une URL valide (ex: https://tonbot.com)" }),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  // Dashboard commerçant — authentification JWT (Phase 5)
  JWT_SECRET: z
    .string()
    .min(32, "JWT_SECRET doit faire au moins 32 caractères"),
  // Durée de validité d'un token : « 3600 », « 45m », « 12h » ou « 7d ».
  JWT_EXPIRES_IN: z
    .string()
    .regex(/^\d+[smhd]?$/, "JWT_EXPIRES_IN doit être un nombre de secondes ou une durée (ex: 45m, 12h, 7d)")
    .default("7d"),
  // Durée de session ABSOLUE (jours) : au-delà, /api/auth/refresh refuse et
  // impose une reconnexion, même si le token a été renouvelé entre-temps.
  JWT_MAX_SESSION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  DASHBOARD_ADMIN_EMAIL: z.string().email("DASHBOARD_ADMIN_EMAIL doit être un email valide"),
  DASHBOARD_ADMIN_PASSWORD: z.string().min(8, "DASHBOARD_ADMIN_PASSWORD doit faire au moins 8 caractères"),
});

const databaseSchema = z.object({
  DATABASE_URL: z
    .string()
    .startsWith("postgresql://", { message: "DATABASE_URL doit commencer par postgresql://" }),
});

const redisSchema = z.object({
  REDIS_URL: z.string().startsWith("redis://", { message: "REDIS_URL doit commencer par redis://" }),
  REDIS_PASSWORD: z.string().min(1, "REDIS_PASSWORD est obligatoire"),
  REDIS_PREFIX: z.string().default("afribot:"),
  SESSION_TTL: z.coerce.number().int().positive().default(1800),
});

const evolutionSchema = z.object({
  EVOLUTION_API_URL: z.string().url("EVOLUTION_API_URL doit être une URL valide"),
  EVOLUTION_API_KEY: z.string().min(1, "EVOLUTION_API_KEY est obligatoire"),
  EVOLUTION_INSTANCE_NAME: z.string().min(1, "EVOLUTION_INSTANCE_NAME est obligatoire"),
  // RÈGLE ABSOLUE : uniquement la Cloud API Meta officielle, jamais Baileys
  INTEGRATION: z.literal("WHATSAPP-BUSINESS", {
    error:
      "INTEGRATION doit valoir WHATSAPP-BUSINESS (Cloud API Meta officiel). " +
      "Baileys est interdit : risque de bannissement du numéro.",
  }),
  WA_BUSINESS_TOKEN_WEBHOOK: z.string().min(1, "WA_BUSINESS_TOKEN_WEBHOOK est obligatoire"),
  WA_BUSINESS_URL: z.string().url().default("https://graph.facebook.com"),
  WA_BUSINESS_VERSION: z.string().default("v20.0"),
  // Token de vérification du webhook Meta (hub.verify_token). Optionnel :
  // à défaut, WA_BUSINESS_TOKEN_WEBHOOK est réutilisé (compatibilité).
  META_VERIFY_TOKEN: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().min(8).optional()),
});

/** Meta Cloud API (Graph) — lecture du score qualité, templates. Optionnel. */
const metaSchema = z.object({
  META_PHONE_NUMBER_ID: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().optional()),
  META_ACCESS_TOKEN: z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().optional()),
});

const paymentSchema = z.object({
  CINETPAY_SITE_ID: z.string().optional(),
  CINETPAY_API_KEY: z.string().optional(),
  CINETPAY_NOTIFY_URL: z.string().url().optional(),
  CINETPAY_CURRENCY: z.enum(["XOF", "XAF", "CDF", "GNF"]).default("XOF"),
  FEDAPAY_SECRET_KEY: z.string().optional(),
  FEDAPAY_PUBLIC_KEY: z.string().optional(),
  FEDAPAY_ENVIRONMENT: z.enum(["sandbox", "live"]).default("sandbox"),
  // --- MODE B : virement direct Wave / Orange Money / Moov (aucun agrégateur) ---
  // Le "owner" du numéro peut être dans la config dashboard (MerchantConfig) ;
  // ces variables servent de valeurs par défaut de repli.
  MERCHANT_WAVE_NUMBER: z
    .string()
    .regex(/^\+?\d{8,15}$/, "MERCHANT_WAVE_NUMBER invalide (ex: +22670000000 ou 22670000000)")
    .optional(),
  MERCHANT_ORANGE_NUMBER: z
    .string()
    .regex(/^\+?\d{8,15}$/, "MERCHANT_ORANGE_NUMBER invalide (ex: +22674000000 ou 22674000000)")
    .optional(),
  MERCHANT_MOOV_NUMBER: z
    .string()
    .regex(/^\+?\d{8,15}$/, "MERCHANT_MOOV_NUMBER invalide (ex: +22676000000 ou 22676000000)")
    .optional(),
  // --- MODE C : agrégateur PawaPay (activé quand l'entreprise est créée) ---
  // Laisser PAWAPAY_API_TOKEN vide → repli automatique sur le MODE B.
  PAWAPAY_API_TOKEN: z
    .preprocess((v) => (v === "" || v === null ? undefined : v), z.string().optional()),
  PAWAPAY_ENVIRONMENT: z.enum(["sandbox", "production"]).default("sandbox"),
});

const chatwootSchema = z.object({
  CHATWOOT_URL: z.string().url().optional(),
  CHATWOOT_API_KEY: z.string().optional(),
  CHATWOOT_INBOX_ID: z.coerce.number().int().positive().optional(),
  CHATWOOT_ACCOUNT_ID: z.coerce.number().int().positive().optional(),
});

/** Numéro WhatsApp du commerçant (notifications) + horaires d'ouverture (Phase 6). */
const merchantSchema = z.object({
  // Identifiant du tenant mono-commerçant — DOIT rester aligné sur le
  // merchantId signé dans le JWT (auth.routes.ts : 'admin').
  MERCHANT_ID: z.string().min(1).default("admin"),
  MERCHANT_NAME: z.string().min(1).default("Mon commerce"),
  MERCHANT_PHONE: z
    .string()
    .regex(/^\+?\d{8,15}$/, "MERCHANT_PHONE doit être un numéro international (ex: +221771234567 ou 221771234567)")
    .optional(),
  MERCHANT_TIMEZONE: z.string().default("Africa/Dakar"),
  // '' (variable vide dans .env) → undefined (horaires non configurés)
  MERCHANT_OPEN_HOUR: z
    .preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().int().min(0).max(23).optional()),
  MERCHANT_CLOSE_HOUR: z
    .preprocess((v) => (v === "" || v === null ? undefined : v), z.coerce.number().int().min(0).max(24).optional()),
});

const n8nSchema = z.object({
  N8N_URL: z.string().url().optional(),
  N8N_API_KEY: z.string().optional(),
  N8N_ENCRYPTION_KEY: z.string().optional(),
});

/** Voix (Phase 6) — providers de transcription : DigiDays (primaire en WACOME) et SmilGo (fallback). */
const speechSchema = z.object({
  DIGIDAYS_API_TOKEN: z.string().optional(),
  SMILGO_ENDPOINT: z.string().url().optional(),
  SMILGO_API_TOKEN: z.string().optional(),
});

// Campagnes pub ciblées (CTWA + Broadcast) — garde-fous anti-ban Meta
const campaignSchema = z.object({
  META_AD_ACCOUNT_ID: z.string().optional(),
  /// % de blocage déclenchant la pause automatique d'une campagne
  CAMPAIGN_MAX_BLOCK_RATE: z.coerce.number().min(0).max(100).default(2),
  /// Messages/heure selon le tier Meta (Tier 0: 10 | Tier 1: 40 | Tier 2: 400)
  CAMPAIGN_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).default(40),
  /// true = pause automatique si le score qualité passe en YELLOW
  CAMPAIGN_PAUSE_ON_YELLOW: z
    .preprocess((v) => (v === "" || v === null ? undefined : v === "true"), z.boolean())
    .default(false),
});

// Rétention / expiration — politiques de nettoyage automatique
const retentionSchema = z.object({
  /// Minutes avant l'annulation d'une commande Mobile Money restée PENDING
  /// (le stock est alors restauré). Un client en mode B doit pouvoir payer
  /// puis envoyer son code : ne pas descendre sous 15 min.
  ORDER_PENDING_EXPIRY_MINUTES: z.coerce.number().int().min(15).max(10_080).default(60),
  /// Jours avant l'effacement du TEXTE des messages (conversation_logs).
  /// Les métadonnées (preuve d'opt-in, fenêtre 24 h) sont conservées. 0 = jamais.
  CONVERSATION_TEXT_RETENTION_DAYS: z.coerce.number().int().min(0).max(3650).default(90),
});

/** Chaîne optionnelle : '' (variable vide dans .env) → undefined. */
const optionalString = z.preprocess((v) => (v === "" || v === null ? undefined : v), z.string().min(1).optional());
/** Booléen « true » / « false » ('' ou absent → false). */
const booleanFlagOff = z
  .preprocess((v) => (v === "" || v === null || v === undefined ? undefined : v === "true"), z.boolean())
  .default(false);

// Relais SMS des messages transactionnels non lus sur WhatsApp (Phase 6).
// Désactivé par défaut ; aucun envoi réel sans fournisseur payant configuré.
const smsSchema = z.object({
  /// true = enregistre les messages transactionnels et lance le job de relais SMS
  SMS_FALLBACK_ENABLED: booleanFlagOff,
  /// Délai (minutes) sans accusé « lu » avant l'envoi du SMS (240 = 4 h)
  SMS_FALLBACK_DELAY_MINUTES: z.coerce.number().int().min(1).max(10_080).default(240),
  /// Intervalle (minutes) entre deux passages du job
  SMS_FALLBACK_INTERVAL_MINUTES: z.coerce.number().int().min(1).max(1_440).default(5),
  /// Nombre maximal de SMS envoyés par passage
  SMS_FALLBACK_BATCH_SIZE: z.coerce.number().int().min(1).max(500).default(50),
  /// Âge maximal (heures) d'un message encore relayable : au-delà, plus de SMS (info périmée)
  SMS_FALLBACK_MAX_AGE_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /// none = simulation (journal seulement) | africastalking | twilio
  SMS_PROVIDER: z.enum(["none", "africastalking", "twilio"]).default("none"),
  /// Expéditeur : Sender ID alphanumérique (Africa's Talking) ou numéro / Messaging Service SID (Twilio)
  SMS_SENDER_ID: optionalString,
  AFRICASTALKING_USERNAME: optionalString,
  AFRICASTALKING_API_KEY: optionalString,
  /// true = API sandbox d'Africa's Talking (aucun SMS réel)
  AFRICASTALKING_SANDBOX: booleanFlagOff,
  TWILIO_ACCOUNT_SID: optionalString,
  TWILIO_AUTH_TOKEN: optionalString,
});

// ---------------------------------------------------------------------------
// Fusion des schémas + validation
// ---------------------------------------------------------------------------

const envSchema = serverSchema
  .merge(databaseSchema)
  .merge(redisSchema)
  .merge(evolutionSchema)
  .merge(metaSchema)
  .merge(paymentSchema)
  .merge(chatwootSchema)
  .merge(merchantSchema)
  .merge(n8nSchema)
  .merge(speechSchema)
  .merge(campaignSchema)
  .merge(retentionSchema)
  .merge(smsSchema);

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `  - ${issue.path.join(".") || "(racine)"} : ${issue.message}`)
    .join("\n");
  throw new Error(`Variables d'environnement invalides ou manquantes :\n${details}`);
}

// Validation métier après fusion : horaires définis ensemble (ou pas du tout).
// Fait ici plutôt qu'en .refine() car ZodEffects (refine) n'est plus
// fusionnable via .merge() avec les autres schemas.
const merchantEnv = parsed.data;
if ((merchantEnv.MERCHANT_OPEN_HOUR === undefined) !== (merchantEnv.MERCHANT_CLOSE_HOUR === undefined)) {
  throw new Error(
    "Variables d'environnement invalides :\n" +
      "  - MERCHANT_OPEN_HOUR / MERCHANT_CLOSE_HOUR : doivent être définis ensemble (ou pas du tout).",
  );
}

// Fournisseur SMS choisi → ses identifiants sont obligatoires (fail-fast).
const smsMissing: string[] = [];
if (merchantEnv.SMS_PROVIDER === "africastalking") {
  if (!merchantEnv.AFRICASTALKING_USERNAME) smsMissing.push("AFRICASTALKING_USERNAME");
  if (!merchantEnv.AFRICASTALKING_API_KEY) smsMissing.push("AFRICASTALKING_API_KEY");
}
if (merchantEnv.SMS_PROVIDER === "twilio") {
  if (!merchantEnv.TWILIO_ACCOUNT_SID) smsMissing.push("TWILIO_ACCOUNT_SID");
  if (!merchantEnv.TWILIO_AUTH_TOKEN) smsMissing.push("TWILIO_AUTH_TOKEN");
  if (!merchantEnv.SMS_SENDER_ID) smsMissing.push("SMS_SENDER_ID");
}
if (smsMissing.length > 0) {
  throw new Error(
    "Variables d'environnement invalides :\n" +
      smsMissing.map((name) => `  - ${name} : obligatoire avec SMS_PROVIDER=${merchantEnv.SMS_PROVIDER}`).join("\n"),
  );
}

// Validation timezone IANA (fail-fast)
function validateTimezone(tz: string): void {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "numeric" }).format(new Date());
  } catch {
    throw new Error(
      `Variables d'environnement invalides :\n  - MERCHANT_TIMEZONE : "${tz}" n'est pas un fuseau horaire IANA valide.`
    );
  }
}

// Appel après la validation merchantEnv
validateTimezone(merchantEnv.MERCHANT_TIMEZONE);

// ---------------------------------------------------------------------------
// Objet config typé, regroupé par thème
// ---------------------------------------------------------------------------

const env = parsed.data;

/** « 7d » / « 12h » / « 45m » / « 30s » / « 3600 » → secondes (déjà validé par Zod). */
function durationToSeconds(value: string): number {
  const match = /^(\d+)([smhd]?)$/.exec(value);
  if (!match) throw new Error(`Durée invalide : ${value}`);
  const amount = Number(match[1]);
  const unit = match[2] ?? "";
  const factor = unit === "d" ? 86_400 : unit === "h" ? 3_600 : unit === "m" ? 60 : 1;
  return amount * factor;
}

export const config = {
  server: {
    nodeEnv: env.NODE_ENV,
    isProduction: env.NODE_ENV === "production",
    port: env.PORT,
    appUrl: env.APP_URL,
    logLevel: env.LOG_LEVEL,
    jwtSecret: env.JWT_SECRET,
    jwtExpiresIn: env.JWT_EXPIRES_IN,
    /** Durée de validité du token en secondes (signature JWT typée). */
    jwtExpiresInSeconds: durationToSeconds(env.JWT_EXPIRES_IN),
    /** Durée maximale d'une session (refresh compris), en secondes. */
    jwtMaxSessionSeconds: env.JWT_MAX_SESSION_DAYS * 86_400,
    /** Émetteur / audience signés et vérifiés dans chaque token. */
    jwtIssuer: "afribot",
    jwtAudience: "afribot-dashboard",
    dashboardAdminEmail: env.DASHBOARD_ADMIN_EMAIL,
    dashboardAdminPassword: env.DASHBOARD_ADMIN_PASSWORD,
  },
  database: { url: env.DATABASE_URL },
  redis: {
    url: env.REDIS_URL,
    password: env.REDIS_PASSWORD,
    prefix: env.REDIS_PREFIX,
    sessionTtl: env.SESSION_TTL,
  },
  evolution: {
    apiUrl: env.EVOLUTION_API_URL,
    apiKey: env.EVOLUTION_API_KEY,
    instanceName: env.EVOLUTION_INSTANCE_NAME,
    integration: env.INTEGRATION,
    waBusinessTokenWebhook: env.WA_BUSINESS_TOKEN_WEBHOOK,
    waBusinessUrl: env.WA_BUSINESS_URL,
    waBusinessVersion: env.WA_BUSINESS_VERSION,
    /** Token hub.verify_token du webhook Meta (repli : WA_BUSINESS_TOKEN_WEBHOOK). */
    metaVerifyToken: env.META_VERIFY_TOKEN ?? env.WA_BUSINESS_TOKEN_WEBHOOK,
  },
  meta: {
    phoneNumberId: env.META_PHONE_NUMBER_ID,
    accessToken: env.META_ACCESS_TOKEN,
  },
  payment: {
    cinetpay: {
      siteId: env.CINETPAY_SITE_ID,
      apiKey: env.CINETPAY_API_KEY,
      notifyUrl: env.CINETPAY_NOTIFY_URL,
      currency: env.CINETPAY_CURRENCY,
      baseUrl: "https://api-checkout.cinetpay.com/v2",
    },
    fedapay: {
      secretKey: env.FEDAPAY_SECRET_KEY,
      publicKey: env.FEDAPAY_PUBLIC_KEY,
      environment: env.FEDAPAY_ENVIRONMENT,
    },
    direct: {
      waveNumber: env.MERCHANT_WAVE_NUMBER,
      orangeNumber: env.MERCHANT_ORANGE_NUMBER,
      moovNumber: env.MERCHANT_MOOV_NUMBER,
    },
    pawapay: {
      apiToken: env.PAWAPAY_API_TOKEN,
      environment: env.PAWAPAY_ENVIRONMENT,
      baseUrl: env.PAWAPAY_ENVIRONMENT === "production" ? "https://api.pawapay.io" : "https://api.sandbox.pawapay.io",
    },
  },
  chatwoot: {
    url: env.CHATWOOT_URL,
    apiKey: env.CHATWOOT_API_KEY,
    inboxId: env.CHATWOOT_INBOX_ID,
    accountId: env.CHATWOOT_ACCOUNT_ID,
  },
  merchant: {
    id: env.MERCHANT_ID,
    name: env.MERCHANT_NAME,
    phone: env.MERCHANT_PHONE,
    timezone: env.MERCHANT_TIMEZONE,
    openHour: env.MERCHANT_OPEN_HOUR,
    closeHour: env.MERCHANT_CLOSE_HOUR,
  },
  n8n: {
    url: env.N8N_URL,
    apiKey: env.N8N_API_KEY,
    encryptionKey: env.N8N_ENCRYPTION_KEY,
  },
  speech: {
    digiDays: { token: env.DIGIDAYS_API_TOKEN },
    smigo: { endpoint: env.SMILGO_ENDPOINT, token: env.SMILGO_API_TOKEN },
  },
  campaigns: {
    metaAdAccountId: env.META_AD_ACCOUNT_ID,
    maxBlockRate: env.CAMPAIGN_MAX_BLOCK_RATE,
    rateLimitPerHour: env.CAMPAIGN_RATE_LIMIT_PER_HOUR,
    pauseOnYellow: env.CAMPAIGN_PAUSE_ON_YELLOW,
  },
  retention: {
    orderPendingExpiryMinutes: env.ORDER_PENDING_EXPIRY_MINUTES,
    conversationTextDays: env.CONVERSATION_TEXT_RETENTION_DAYS,
  },
  sms: {
    provider: env.SMS_PROVIDER,
    senderId: env.SMS_SENDER_ID,
    africasTalking: {
      username: env.AFRICASTALKING_USERNAME,
      apiKey: env.AFRICASTALKING_API_KEY,
      sandbox: env.AFRICASTALKING_SANDBOX,
    },
    twilio: {
      accountSid: env.TWILIO_ACCOUNT_SID,
      authToken: env.TWILIO_AUTH_TOKEN,
    },
    fallback: {
      enabled: env.SMS_FALLBACK_ENABLED,
      delayMinutes: env.SMS_FALLBACK_DELAY_MINUTES,
      intervalMinutes: env.SMS_FALLBACK_INTERVAL_MINUTES,
      batchSize: env.SMS_FALLBACK_BATCH_SIZE,
      maxAgeHours: env.SMS_FALLBACK_MAX_AGE_HOURS,
    },
  },
} as const;

export type Config = typeof config;
