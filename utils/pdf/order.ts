import moment from 'moment';

// db.queries › inPdfOrder orders a print's snapshot the same way, so a snapshot and a live render agree.
export function comparePlacesForPdf(
  p1: { id: number; placeLastObservedAt: string },
  p2: { id: number; placeLastObservedAt: string },
) {
  return moment(p2.placeLastObservedAt).diff(moment(p1.placeLastObservedAt)) || p1.id - p2.id;
}

// Observations of one day come back from the query in no fixed order, so two prints could disagree.
export function compareFormsForPdf(
  f1: { id: number; observedAt: string | Date },
  f2: { id: number; observedAt: string | Date },
) {
  return moment(f2.observedAt).diff(moment(f1.observedAt)) || f1.id - f2.id;
}

export function inSnapshotOrder<T extends { id: number }>(places: T[], placeIds: number[]): T[] {
  const byId = new Map(places.map((place) => [place.id, place]));
  return placeIds.map((id) => {
    const place = byId.get(id);
    if (!place) throw new Error(`Place ${id} left the request while its PDF was printed`);
    return place;
  });
}
