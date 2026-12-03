import { getFirebaseFunctions } from './firebase';

export type PlayerAttributes = {
  pac: number;
  dri: number;
  sho: number;
  def: number;
  pas: number;
  phy: number;
};

export type PlayerCardEvaluation = {
  academyId: string;
  playerUid: string;
  source: 'training' | 'match';
  attributes: PlayerAttributes;
  manOfTheMatch: boolean;
};

export async function ensureOwnerPlayerCard(): Promise<{
  attributes: PlayerAttributes;
  rating: number;
  ownerCardOverride: boolean;
}> {
  const [functions, { httpsCallable }] = await Promise.all([
    getFirebaseFunctions(),
    import('firebase/functions'),
  ]);
  const result = await httpsCallable<
    Record<string, never>,
    { attributes: PlayerAttributes; rating: number; ownerCardOverride: boolean }
  >(functions, 'ensureOwnerPlayerCard')({});
  return result.data;
}

export async function submitPlayerCardEvaluation(
  input: PlayerCardEvaluation,
): Promise<{ attributes: PlayerAttributes; rating: number; manOfTheMatch: boolean }> {
  const [functions, { httpsCallable }] = await Promise.all([
    getFirebaseFunctions(),
    import('firebase/functions'),
  ]);
  const result = await httpsCallable<
    PlayerCardEvaluation,
    { attributes: PlayerAttributes; rating: number; manOfTheMatch: boolean }
  >(functions, 'submitPlayerCardEvaluation')(input);
  return result.data;
}
