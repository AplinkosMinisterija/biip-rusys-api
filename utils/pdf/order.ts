import moment from 'moment';

// db.queries › inPdfOrder orders a print's snapshot the same way, so a snapshot and a live render agree.
export function comparePlacesForPdf(
  p1: { id: number; placeLastObservedAt: string },
  p2: { id: number; placeLastObservedAt: string },
) {
  return moment(p2.placeLastObservedAt).diff(moment(p1.placeLastObservedAt)) || p1.id - p2.id;
}

export function inSnapshotOrder<T extends { id: number }>(places: T[], placeIds: number[]): T[] {
  const byId = new Map(places.map((place) => [place.id, place]));
  return placeIds.map((id) => {
    const place = byId.get(id);
    if (!place) throw new Error(`Place ${id} left the request while its PDF was printed`);
    return place;
  });
}
