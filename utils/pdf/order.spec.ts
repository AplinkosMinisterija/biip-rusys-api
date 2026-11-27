import { comparePlacesForPdf } from './order';

describe('comparePlacesForPdf', () => {
  it('puts the most recently observed place first', () => {
    const places = [
      { id: 1, placeLastObservedAt: '2024-05-01' },
      { id: 2, placeLastObservedAt: '2025-01-01' },
    ];

    expect(places.sort(comparePlacesForPdf).map(({ id }) => id)).toEqual([2, 1]);
  });

  it('orders places observed on the same day by id, so every run prints them in one order', () => {
    const places = [
      { id: 9, placeLastObservedAt: '2025-01-01' },
      { id: 3, placeLastObservedAt: '2025-01-01' },
    ];

    expect(places.sort(comparePlacesForPdf).map(({ id }) => id)).toEqual([3, 9]);
  });
});
