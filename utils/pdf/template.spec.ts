import { getTemplateHtml } from '../html';

const place = (n: number) => ({
  id: n,
  placeCode: `RAD-X-${n}`,
  placeAreaText: '1 m²',
  screenshot: '',
  coordinates: [] as unknown[],
  forms: [] as unknown[],
  hasActivity: false,
  hasArea: false,
  hasEvolution: false,
  species: 1,
});

const placesPart = (placesOffset: number) =>
  getTemplateHtml('request-pdf.ejs', {
    sections: { places: true },
    placesOffset,
    places: [place(placesOffset + 1)],
    speciesById: { 1: { speciesName: 'Rūšis', speciesNameLatin: 'Species', speciesConventionsText: '' } },
    isInvasive: false,
    showCoordinates: false,
  });

describe('request-pdf.ejs by part', () => {
  it('numbers the places of a later part on from the earlier parts', () => {
    const html = placesPart(400);

    expect(html).toContain('401.');
    expect(html).not.toContain('<h1>Radavietės</h1>');
  });

  it('opens the places with their heading in the first part', () => {
    expect(placesPart(0)).toContain('<h1>Radavietės</h1>');
  });
});

describe('footer.ejs', () => {
  const footer = (numbers?: string) =>
    getTemplateHtml('footer.ejs', { id: 1, systemName: 'Išrašas', ...(numbers && { numbers }) });

  it('prints both sides by default', () => {
    expect(footer()).toContain('class="pageNumber"');
    expect(footer()).not.toContain('visibility: hidden');
  });

  it('leaves the page numbers out of a part', () => {
    expect(footer('none')).not.toContain('pageNumber');
    expect(footer('none')).toContain('Išrašas Nr. 1');
  });

  it('prints only the page numbers, keeping the left text in place unseen', () => {
    expect(footer('only')).toContain('class="pageNumber"');
    expect(footer('only')).toContain('visibility: hidden');
  });
});
