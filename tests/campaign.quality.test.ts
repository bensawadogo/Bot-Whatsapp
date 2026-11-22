/**
 * Score qualité Meta & limites d'envoi (RÈGLES META 3 & 4) — axios mocké.
 */
const mockGet = jest.fn();

jest.mock('axios', () => ({
  __esModule: true,
  default: { get: (...a: unknown[]): unknown => mockGet(...a) },
}));
jest.mock('../src/config/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

import { config } from '../src/config/env';
import {
  checkQualityBeforeSend,
  getQualitySnapshot,
  tierFromRating,
} from '../src/modules/campaigns/campaign.quality';

const meta = config.meta as { phoneNumberId?: string | undefined; accessToken?: string | undefined };
const campaigns = config.campaigns as { rateLimitPerHour: number; pauseOnYellow: boolean };
const saved = { ...meta, ...campaigns };

beforeEach(() => {
  mockGet.mockReset();
  meta.phoneNumberId = '123456';
  meta.accessToken = 'meta-token';
  campaigns.rateLimitPerHour = 1000; // jamais le facteur limitant sauf test dédié
  campaigns.pauseOnYellow = false;
});

afterAll(() => {
  Object.assign(meta, { phoneNumberId: saved.phoneNumberId, accessToken: saved.accessToken });
  Object.assign(campaigns, { rateLimitPerHour: saved.rateLimitPerHour, pauseOnYellow: saved.pauseOnYellow });
});

const rating = (value: unknown): void => {
  mockGet.mockResolvedValue({ data: { quality_rating: value } });
};

describe('tierFromRating', () => {
  it('ROUGE → TIER_0, le reste → TIER_1', () => {
    expect(tierFromRating('RED')).toBe('TIER_0');
    expect(tierFromRating('YELLOW')).toBe('TIER_1');
    expect(tierFromRating('GREEN')).toBe('TIER_1');
  });
});

describe('checkQualityBeforeSend', () => {
  it('sans identifiants Meta : GREEN conservateur, aucun appel réseau', async () => {
    meta.accessToken = undefined;
    const check = await checkQualityBeforeSend('admin');
    expect(check).toMatchObject({ rating: 'GREEN', allowed: true, reason: null, tier: 'TIER_1', dailyLimit: 1000, hourlyLimit: 40 });
    expect(mockGet).not.toHaveBeenCalled();
  });

  it('GREEN : autorisé, limite horaire du tier (plafonnée par CAMPAIGN_RATE_LIMIT_PER_HOUR)', async () => {
    rating('GREEN');
    await expect(checkQualityBeforeSend('admin')).resolves.toMatchObject({ allowed: true, hourlyLimit: 40 });

    campaigns.rateLimitPerHour = 15;
    await expect(checkQualityBeforeSend('admin')).resolves.toMatchObject({ hourlyLimit: 15 });
  });

  it('RED : campagnes BLOQUÉES, limite horaire 0, tier 0', async () => {
    rating('RED');
    const check = await checkQualityBeforeSend('admin');
    expect(check).toMatchObject({ rating: 'RED', allowed: false, tier: 'TIER_0', dailyLimit: 250, hourlyLimit: 0 });
    expect(check.reason).toContain('ROUGE');
  });

  it('YELLOW + CAMPAIGN_PAUSE_ON_YELLOW → refusé', async () => {
    rating('YELLOW');
    campaigns.pauseOnYellow = true;
    const check = await checkQualityBeforeSend('admin');
    expect(check).toMatchObject({ rating: 'YELLOW', allowed: false });
    expect(check.reason).toContain('CAMPAIGN_PAUSE_ON_YELLOW');
  });

  it('YELLOW sinon → autorisé mais plafonné à 100 / heure, avec avertissement', async () => {
    rating('YELLOW');
    campaigns.rateLimitPerHour = 5000;
    const check = await checkQualityBeforeSend('admin');
    expect(check.allowed).toBe(true);
    expect(check.hourlyLimit).toBeLessThanOrEqual(100);
    expect(check.reason).toContain('JAUNE');
  });

  it('valeur inconnue renvoyée par Meta → traitée comme GREEN', async () => {
    rating('PURPLE');
    await expect(checkQualityBeforeSend('admin')).resolves.toMatchObject({ rating: 'GREEN', allowed: true });
  });

  it('API Meta indisponible → prudence : traité comme JAUNE (jamais comme VERT)', async () => {
    mockGet.mockRejectedValue(new Error('ETIMEDOUT'));
    const check = await checkQualityBeforeSend('admin');
    expect(check.rating).toBe('YELLOW');
    expect(check.hourlyLimit).toBeLessThanOrEqual(100);
  });

  it('interroge le bon numéro avec le jeton Bearer', async () => {
    rating('GREEN');
    await checkQualityBeforeSend('admin');
    const [url, options] = mockGet.mock.calls[0] as [string, { params: unknown; headers: Record<string, string> }];
    expect(url).toContain('/123456');
    expect(options.params).toEqual({ fields: 'quality_rating' });
    expect(options.headers.Authorization).toBe('Bearer meta-token');
  });

  it('getQualitySnapshot = même résultat', async () => {
    rating('RED');
    await expect(getQualitySnapshot('admin')).resolves.toMatchObject({ rating: 'RED', allowed: false });
  });
});
