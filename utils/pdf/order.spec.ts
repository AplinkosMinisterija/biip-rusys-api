import { compareFormsForPdf, comparePlacesForPdf, inSnapshotOrder } from './order';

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

describe('inSnapshotOrder', () => {
  it('keeps the order the PDF started with, even when a place has since been observed again', () => {
    const places = [
      { id: 2, placeLastObservedAt: '2026-11-30' },
      { id: 1, placeLastObservedAt: '2025-01-01' },
    ];

    expect(inSnapshotOrder(places, [1, 2]).map(({ id }) => id)).toEqual([1, 2]);
  });

  it('refuses a part that lost one of its places while the PDF was printed', () => {
    expect(() => inSnapshotOrder([{ id: 1 }], [1, 2])).toThrow('Place 2');
  });
});

describe('compareFormsForPdf', () => {
  it('lists the latest observation first', () => {
    const forms = [
      { id: 1, observedAt: '2009-10-24' },
      { id: 2, observedAt: '2010-08-01' },
    ];

    expect(forms.sort(compareFormsForPdf).map(({ id }) => id)).toEqual([2, 1]);
  });

  it('lists observations of one day in the order they were entered, whatever order the query returned', () => {
    const forms = [
      { id: 46432, observedAt: '2010-08-01T00:00:00.000Z' },
      { id: 35199, observedAt: '2010-08-01T00:00:00.000Z' },
    ];

    expect(forms.sort(compareFormsForPdf).map(({ id }) => id)).toEqual([35199, 46432]);
  });
});
