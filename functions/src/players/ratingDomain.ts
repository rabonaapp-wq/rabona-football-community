export const PLAYER_ATTRIBUTE_KEYS = ['pac', 'dri', 'sho', 'def', 'pas', 'phy'] as const;

export type PlayerAttribute = (typeof PLAYER_ATTRIBUTE_KEYS)[number];
export type PlayerAttributes = Record<PlayerAttribute, number>;

type AttributeWeights = Record<PlayerAttribute, number>;

const POSITION_WEIGHTS: Record<string, AttributeWeights> = {
  ST: { pac: 0.2, dri: 0.2, sho: 0.3, def: 0.05, pas: 0.1, phy: 0.15 },
  CF: { pac: 0.2, dri: 0.2, sho: 0.25, def: 0.05, pas: 0.15, phy: 0.15 },
  LW: { pac: 0.25, dri: 0.25, sho: 0.18, def: 0.07, pas: 0.15, phy: 0.1 },
  RW: { pac: 0.25, dri: 0.25, sho: 0.18, def: 0.07, pas: 0.15, phy: 0.1 },
  W: { pac: 0.25, dri: 0.25, sho: 0.18, def: 0.07, pas: 0.15, phy: 0.1 },
  LM: { pac: 0.23, dri: 0.22, sho: 0.16, def: 0.1, pas: 0.17, phy: 0.12 },
  RM: { pac: 0.23, dri: 0.22, sho: 0.16, def: 0.1, pas: 0.17, phy: 0.12 },
  CAM: { pac: 0.14, dri: 0.2, sho: 0.17, def: 0.06, pas: 0.3, phy: 0.13 },
  CM: { pac: 0.12, dri: 0.16, sho: 0.12, def: 0.17, pas: 0.28, phy: 0.15 },
  CDM: { pac: 0.1, dri: 0.1, sho: 0.07, def: 0.28, pas: 0.22, phy: 0.23 },
  CB: { pac: 0.12, dri: 0.05, sho: 0.03, def: 0.38, pas: 0.12, phy: 0.3 },
  LB: { pac: 0.23, dri: 0.12, sho: 0.05, def: 0.25, pas: 0.15, phy: 0.2 },
  RB: { pac: 0.23, dri: 0.12, sho: 0.05, def: 0.25, pas: 0.15, phy: 0.2 },
  FB: { pac: 0.23, dri: 0.12, sho: 0.05, def: 0.25, pas: 0.15, phy: 0.2 },
  GK: { pac: 0.1, dri: 0.1, sho: 0.1, def: 0.3, pas: 0.2, phy: 0.2 },
};

const POSITION_ALIASES: Record<string, string> = {
  مهاجم: 'ST',
  جناح: 'W',
  'لاعب وسط': 'CM',
  وسط: 'CM',
  'وسط مهاجم': 'CAM',
  'صانع ألعاب': 'CAM',
  ظهير: 'FB',
  مدافع: 'CB',
  حارس: 'GK',
  'حارس مرمى': 'GK',
  FORWARD: 'ST',
  STRIKER: 'ST',
  WINGER: 'W',
  MIDFIELDER: 'CM',
  DEFENDER: 'CB',
  GOALKEEPER: 'GK',
};

export function initialPlayerAttributes(): PlayerAttributes {
  return { pac: 60, dri: 60, sho: 60, def: 60, pas: 60, phy: 60 };
}

export function resolveManOfTheMatch(
  source: 'training' | 'match',
  currentAward: boolean,
  matchAward: boolean,
): boolean {
  return source === 'match' ? matchAward : currentAward;
}

export function calculateOverallRating(position: string, attributes: PlayerAttributes): number {
  const normalizedPosition = position.trim().toUpperCase();
  const positionCode = POSITION_ALIASES[normalizedPosition] || normalizedPosition;
  const weights = POSITION_WEIGHTS[positionCode] ||
    { pac: 1 / 6, dri: 1 / 6, sho: 1 / 6, def: 1 / 6, pas: 1 / 6, phy: 1 / 6 };
  const weightedRating = PLAYER_ATTRIBUTE_KEYS.reduce(
    (total, key) => total + attributes[key] * weights[key],
    0,
  );
  return Math.round(weightedRating);
}

export function parsePlayerAttributes(value: unknown): PlayerAttributes | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const attributes = value as Record<string, unknown>;
  if (Object.keys(attributes).some((key) =>
    !PLAYER_ATTRIBUTE_KEYS.some((allowedKey) => allowedKey === key)
  ) || !PLAYER_ATTRIBUTE_KEYS.every((key) =>
    Number.isInteger(attributes[key]) &&
    Number(attributes[key]) >= 1 &&
    Number(attributes[key]) <= 99
  )) return null;
  return {
    pac: Number(attributes.pac),
    dri: Number(attributes.dri),
    sho: Number(attributes.sho),
    def: Number(attributes.def),
    pas: Number(attributes.pas),
    phy: Number(attributes.phy),
  };
}
