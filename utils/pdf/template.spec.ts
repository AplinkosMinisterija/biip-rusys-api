import { getTemplateHtml } from '../html';
import { summaryWindow } from './parts';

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
    speciesById: {
      1: { speciesName: 'Rūšis', speciesNameLatin: 'Species', speciesConventionsText: '' },
    },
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

const species = {
  1: { speciesName: 'Rūšis', speciesNameLatin: 'Species', speciesConventionsText: '' },
};

const summaryPart = (
  summary: Record<string, unknown>,
  rows: { places?: unknown[]; informationalRows?: unknown[] } = {},
) =>
  getTemplateHtml('request-pdf.ejs', {
    sections: { summary: true },
    summary,
    places: rows.places ?? [],
    informationalRows: rows.informationalRows ?? [],
    speciesById: species,
    isInvasive: false,
    systemName: 'Išrašas',
    systemNameFrom: 'SRIS',
    systemNameShort: 'saugomų rūšių',
    id: 7,
    createdAt: '2026-01-01',
    dateNowFull: '2026-01-02 10:00',
    dateUntil: '2026-01-01',
    reason: '-',
    teritory: 'Laisvai pažymėta teritorija',
    speciesNames: 'Rūšis',
    previewScreenshot: '',
    legendData: [],
  });

const window = (offset: number, end: number, placesCount: number, informationalCount: number) => {
  const summary = summaryWindow(offset, placesCount, informationalCount);
  expect(summary.end).toBe(end);
  return summary;
};

describe('request-pdf.ejs summary windows', () => {
  it('prints a summary that fits one window as before: cover, headings, auto column widths', () => {
    const html = summaryPart(window(0, 2, 1, 1), {
      places: [{ ...place(1), placeLastObservedAt: '2026-01-01' }],
      informationalRows: [{ species: 1, observedAt: '2026-01-01', number: 1 }],
    });

    expect(html).toContain('IŠRAŠAS');
    expect(html).toContain('<h1>Teritorijoje aptiktos radavietės</h1>');
    expect(html).toContain('radavietės (pavieniai stebėjimai):');
    expect(html).not.toContain('<colgroup>');
    expect(html).not.toContain('display: none');
  });

  it('continues a later window with the table rows only, numbered on, at fixed widths', () => {
    const html = summaryPart(window(15000, 30000, 40000, 0), {
      places: [{ ...place(15001), placeLastObservedAt: '2026-01-01' }],
    });

    expect(html).not.toContain('IŠRAŠAS');
    expect(html).not.toContain('Išrašo santrauka');
    expect(html).not.toContain('Teritorijoje aptinkamų');
    expect(html).toContain('15001.');
    expect(html).toContain('<colgroup>');
  });

  it('keeps the stripes in step when a window starts on an odd row', () => {
    const html = summaryPart(window(30000, 40001, 40000, 1), {
      places: [{ ...place(30001), placeLastObservedAt: '2026-01-01' }],
      informationalRows: [{ species: 1, observedAt: '2026-01-01', number: 1 }],
    });

    expect(html.match(/<tr style="display: none"><\/tr>/g)).toBeNull();
    const odd = summaryPart(window(30001, 40001, 40000, 1), {
      places: [{ ...place(30002), placeLastObservedAt: '2026-01-01' }],
    });
    expect(odd).toContain('<tr style="display: none"></tr>');
  });

  it('opens the single observations in the window where the places end', () => {
    const html = summaryPart(window(30000, 40001, 40000, 1), {
      places: [{ ...place(30001), placeLastObservedAt: '2026-01-01' }],
      informationalRows: [{ species: 1, observedAt: '2026-01-01', number: 1 }],
    });

    expect(html).toContain('radavietės (pavieniai stebėjimai):');
    expect(html.indexOf('30001.')).toBeLessThan(html.indexOf('pavieniai stebėjimai'));
  });

  it('says no single observations were found only once, at the end', () => {
    const first = summaryPart(window(0, 15000, 20000, 0), { places: [place(1)] });
    const last = summaryPart(window(15000, 20000, 20000, 0), { places: [place(15001)] });

    expect(first).not.toContain('(pavienių stebėjimų)');
    expect(last).toContain('(pavienių stebėjimų)');
  });
});

describe('request-pdf.ejs informational parts', () => {
  const informationalPart = (informationalOffset: number) =>
    getTemplateHtml('request-pdf.ejs', {
      sections: { informational: true },
      informationalOffset,
      informationalForms: {
        1: { screenshot: '', forms: [], hasActivity: false, hasEvolution: false },
      },
      speciesById: species,
      isInvasive: false,
      showCoordinates: false,
    });

  it('opens with the heading and numbers from 1 in the first part', () => {
    const html = informationalPart(0);

    expect(html).toContain('<h1>Radavietės (pavieniai stebėjimai)</h1>');
    expect(html).toContain('<h1>1. Rūšis</h1>');
  });

  it('numbers a later part on from the species before it, without the heading', () => {
    const html = informationalPart(3);

    expect(html).not.toContain('<h1>Radavietės (pavieniai stebėjimai)</h1>');
    expect(html).toContain('<h1>4. Rūšis</h1>');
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
