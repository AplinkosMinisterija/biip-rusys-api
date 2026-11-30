import { placeScreenshotHash } from './screenshots';

describe('placeScreenshotHash', () => {
  it('changes when the place geometry changes', () => {
    expect(placeScreenshotHash(1, 'a')).not.toBe(placeScreenshotHash(1, 'b'));
  });

  it('is stable for an unchanged place', () => {
    expect(placeScreenshotHash(1, 'a')).toBe(placeScreenshotHash(1, 'a'));
  });

  it('differs between places with the same geometry', () => {
    expect(placeScreenshotHash(1, 'a')).not.toBe(placeScreenshotHash(2, 'a'));
  });

  it('refuses a place without a geometry hash', () => {
    expect(() => placeScreenshotHash(1, '')).toThrow('geometry hash');
  });
});
