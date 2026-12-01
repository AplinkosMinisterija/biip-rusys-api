// Chrome prints a document of 30k table rows but fails one of 44k ("Printing failed").
export const PDF_PART_SUMMARY_ROWS = 15000;
// A form takes up to two rows with its coordinates, and a group starts with its map.
export const PDF_PART_INFORMATIONAL_FORMS = 2000;

export type InformationalListRow = { species: number; observedAt: string; number: number };

export function toInformationalListRows(
  informationalForms: Record<string, { forms: Array<{ observedAt: string }> }>,
): InformationalListRow[] {
  return Object.entries(informationalForms).flatMap(([species, { forms }]) =>
    forms.map(({ observedAt }, index) => ({
      species: Number(species),
      observedAt,
      number: index + 1,
    })),
  );
}

// A species' forms stay in one part: each species starts a page, so the parts join seamlessly.
export function chunkInformationalSpecies(
  informationalForms: Record<string, { forms?: unknown[] }>,
) {
  const chunks: number[][] = [[]];
  let formsInChunk = 0;
  for (const [speciesId, { forms = [] }] of Object.entries(informationalForms)) {
    if (formsInChunk && formsInChunk + forms.length > PDF_PART_INFORMATIONAL_FORMS) {
      chunks.push([]);
      formsInChunk = 0;
    }
    chunks[chunks.length - 1].push(Number(speciesId));
    formsInChunk += forms.length;
  }
  return chunks;
}

// The summary lists every place, then every single observation, as one run of rows.
export function summaryWindow(offset: number, placesCount: number, informationalCount: number) {
  const rowsCount = placesCount + informationalCount;
  const split = rowsCount > PDF_PART_SUMMARY_ROWS;
  const end = split ? Math.min(offset + PDF_PART_SUMMARY_ROWS, rowsCount) : rowsCount;
  return {
    offset,
    end,
    split,
    placesCount,
    informationalCount,
    informationalStarts: offset <= placesCount && (placesCount < end || end === rowsCount),
    informationalOffset: Math.max(0, offset - placesCount),
  };
}
