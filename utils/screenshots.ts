import { toMD5Hash } from './functions';

// A place map is drawn from the place's current geometry alone, so it can be reused until that changes.
export function placeScreenshotHash(placeId: number, geomHash: string) {
  if (!geomHash) throw new Error(`Place ${placeId} has no geometry hash`);
  return toMD5Hash(`place=${placeId}&geom=${geomHash}`);
}

export function placeScreenshotKey(placeId: number) {
  return `place:${placeId}`;
}
