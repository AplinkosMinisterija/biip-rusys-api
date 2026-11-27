import moment from 'moment';

// The SQL that pages places for a PDF orders them the same way, so parts line up with a single print.
export function comparePlacesForPdf(
  p1: { id: number; placeLastObservedAt: string },
  p2: { id: number; placeLastObservedAt: string },
) {
  return moment(p2.placeLastObservedAt).diff(moment(p1.placeLastObservedAt)) || p1.id - p2.id;
}
