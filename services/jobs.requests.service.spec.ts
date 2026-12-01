jest.mock('../utils/pdf/requests', () => ({
  PDF_PART_PLACES: 400,
  getRequestData: jest.fn(),
  getPlaceScreenshotRefs: jest.fn(),
  getPlaceTableRows: jest.fn(),
  REQUEST_PDF_PARTS: ['summary', 'places', 'informational'],
  getMapsSearchParams: jest.fn().mockResolvedValue(new URLSearchParams()),
}));

const readAll = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  return Buffer.concat(chunks).toString();
};

type FlowChild = { name: string; data: { params: Record<string, unknown> }; opts: object };
const addedFlows: Array<{ children: FlowChild[] }> = [];
jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  FlowProducer: jest.fn().mockImplementation(() => ({
    add: (tree: { children: FlowChild[] }) => addedFlows.push(tree),
  })),
}));

import { Context, ServiceBroker } from 'moleculer';
import { getPlaceScreenshotRefs, getPlaceTableRows, getRequestData } from '../utils/pdf/requests';
import { PassThrough, Readable } from 'stream';
import { chunkInformationalSpecies, summaryWindow } from '../utils/pdf/parts';
import JobsRequestsService, {
  findEmptyScreenshots,
  getRequestSecret,
  getRequestPdfData,
  listPdfParts,
  toScreenshotsByHash,
} from './jobs.requests.service';

type InitiatePdfGenerate = (this: unknown, ctx: Context<{ id: number }>) => Promise<unknown>;

const { initiatePdfGenerate } = JobsRequestsService.prototype as unknown as {
  initiatePdfGenerate: InitiatePdfGenerate;
};

const childrenFor = async (placeCount: number) => {
  (getRequestData as jest.Mock).mockResolvedValue({
    id: 7,
    requestDate: '2026-01-01',
    previewScreenshotHash: 'preview',
    informationalForms: { 3: { hash: 'forms-3', forms: [{ id: 30 }] } },
  });
  (getPlaceScreenshotRefs as jest.Mock).mockResolvedValue(
    Array.from({ length: placeCount }, (_, index) => ({
      id: index + 1,
      hash: `place-${index + 1}`,
    })),
  );
  const broker = new ServiceBroker({ logger: false });
  // The mixin only reads the connection options here; nothing connects until the broker starts.
  Object.assign(broker, { cacher: { client: { options: {} } } });
  const service = broker.createService(JobsRequestsService);
  addedFlows.length = 0;

  await initiatePdfGenerate.call(
    service,
    Context.create(broker, null, { id: 7 }) as Context<{
      id: number;
    }>,
  );

  return addedFlows[0].children;
};

describe('initiatePdfGenerate', () => {
  it('gives every screenshot three attempts with a growing pause', async () => {
    const children = await childrenFor(1);

    expect(children).toHaveLength(3);
    children.forEach(({ opts }) =>
      expect(opts).toEqual({
        attempts: 3,
        backoff: { type: 'exponential', delay: 2000 },
        removeDependencyOnFailure: true,
      }),
    );
  });

  it('reads only place references, not every place with its forms', async () => {
    await childrenFor(3);

    expect(getRequestData).toHaveBeenCalledWith(
      expect.anything(),
      7,
      expect.objectContaining({ loadPlaces: false }),
    );
    expect(getPlaceScreenshotRefs).toHaveBeenCalledWith(expect.anything(), 7, '2026-01-01');
  });

  it('sends the places in chunks of 25', async () => {
    const children = await childrenFor(60);

    const chunks = children.filter(({ name }) => name === 'saveScreenshots');
    expect(chunks.map(({ data }) => (data.params.places as unknown[]).length)).toEqual([
      25, 25, 10,
    ]);
    expect(chunks[0].data.params.places).toContainEqual({ id: 1, hash: 'place-1' });
    expect(children.filter(({ name }) => name === 'saveScreenshot')).toHaveLength(2);
  });
});

describe('toScreenshotsByHash', () => {
  it('keys a single screenshot by hash and a place screenshot by place', () => {
    expect(
      toScreenshotsByHash([
        { hash: 'a', url: '1' },
        [
          { hash: 'b', url: '2', place: 5 },
          { hash: 'c', url: '3', place: 6 },
        ],
      ]),
    ).toEqual({ a: '1', 'place:5': '2', 'place:6': '3' });
  });
});

describe('findEmptyScreenshots', () => {
  const requestData = {
    previewScreenshotHash: 'preview',
    places: [{ id: 5, hash: 'geometry-changed-since-the-photo' }],
    informationalForms: {},
  };

  it('finds a place photographed before its geometry changed', () => {
    expect(findEmptyScreenshots(requestData, { preview: 'p', 'place:5': 'u' })).toEqual({});
  });

  it('reports a place with no screenshot', () => {
    expect(findEmptyScreenshots(requestData, { preview: 'p' })).toEqual({ places: [5] });
  });
});

describe('getRequestPdfData', () => {
  const ctx = {} as Context;
  beforeEach(() => {
    (getRequestData as jest.Mock).mockReset().mockResolvedValue({
      requestDate: '2026-01-01',
      translates: {},
      places: [],
      informationalForms: {},
    });
    (getPlaceTableRows as jest.Mock).mockReset().mockResolvedValue([{ placeCode: 'RAD-1' }]);
  });

  it('renders the whole document live when it has no snapshot, as the admin preview does', async () => {
    const data = await getRequestPdfData(ctx, 7);

    expect(data).toMatchObject({
      sections: { summary: true, places: true, informational: true },
      placesOffset: 0,
    });
    expect(getRequestData).toHaveBeenCalledWith(ctx, 7);
  });

  it('renders the whole document from the places the print started with', async () => {
    await getRequestPdfData(ctx, 7, undefined, 0, [3, 1]);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, { placeIds: [3, 1] });
  });

  it('loads only the places of a places part, taken from the snapshot', async () => {
    const snapshot = Array.from({ length: 801 }, (_, index) => 1000 - index);

    const data = await getRequestPdfData(ctx, 7, 'places', 400, snapshot);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, {
      loadLegend: false,
      loadInformationalForms: false,
      placeIds: snapshot.slice(400, 800),
    });
    expect(data).toMatchObject({ sections: { places: true }, placesOffset: 400 });
  });

  it('gives the summary every place of the snapshot as a table row, without their forms', async () => {
    const rows = [{ species: 1, observedAt: '2026-01-01', number: 1 }];
    const data = await getRequestPdfData(ctx, 7, 'summary', 0, [3, 1], [[1]], rows);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, {
      loadPlaces: false,
      loadInformationalForms: false,
      loadLegend: true,
    });
    expect(getPlaceTableRows).toHaveBeenCalledWith(ctx, 7, {
      date: '2026-01-01',
      translatesAndFormTypes: {},
      placeIds: [3, 1],
    });
    expect(data).toMatchObject({
      sections: { summary: true },
      places: [{ placeCode: 'RAD-1' }],
      informationalRows: rows,
      summary: { offset: 0, end: 3, split: false },
    });
  });

  it('gives a later summary window only its own rows, from both snapshots', async () => {
    const snapshot = Array.from({ length: 20000 }, (_, index) => index + 1);
    const rows = Array.from({ length: 12000 }, (_, index) => ({
      species: 1,
      observedAt: '2026-01-01',
      number: index + 1,
    }));

    const data = await getRequestPdfData(ctx, 7, 'summary', 15000, snapshot, [[1]], rows);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, {
      loadPlaces: false,
      loadInformationalForms: false,
      loadLegend: false,
    });
    expect((getPlaceTableRows as jest.Mock).mock.calls[0][2].placeIds).toEqual(
      snapshot.slice(15000),
    );
    expect(data).toMatchObject({
      informationalRows: rows.slice(0, 10000),
      summary: { split: true, end: 30000, informationalStarts: true },
    });
  });

  it('refuses a part without the snapshot its neighbours are printed from', async () => {
    await expect(getRequestPdfData(ctx, 7, 'places', 0)).rejects.toThrow('snapshot');
    await expect(getRequestPdfData(ctx, 7, 'summary')).rejects.toThrow('snapshot');
  });

  it('loads no places and only its own species for an informational part', async () => {
    (getRequestData as jest.Mock).mockResolvedValue({
      requestDate: '2026-01-01',
      informationalForms: { 11: { hash: 'f11', forms: [{ id: 1 }] } },
    });
    const data = await getRequestPdfData(ctx, 7, 'informational', 2, [], [[5, 9], [11]]);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, {
      loadPlaces: false,
      loadLegend: false,
      informationalSpecies: [11],
    });
    expect(data).toMatchObject({
      sections: { informational: true },
      places: [],
      informationalOffset: 2,
    });
  });

  it('fails a part whose species lost its single observations, so the print takes a new snapshot', async () => {
    (getRequestData as jest.Mock).mockResolvedValue({
      requestDate: '2026-01-01',
      informationalForms: { 5: { hash: 'f5', forms: [{ id: 1 }] } },
    });

    await expect(getRequestPdfData(ctx, 7, 'informational', 0, [], [[5, 9]])).rejects.toThrow(
      'Species 9',
    );
  });

  it('refuses an informational part that starts where no part of the snapshot does', async () => {
    await expect(getRequestPdfData(ctx, 7, 'informational', 1, [], [[5, 9]])).rejects.toThrow(
      'species 1',
    );
  });
});

describe('listPdfParts', () => {
  const describeParts = (placesCount: number, chunks: number[][] = [[]], rows = 0) =>
    listPdfParts(placesCount, chunks, rows).map(({ part, offset }) => `${part}@${offset}`);

  it('splits the places 400 at a time after the summary, then the informational forms', () => {
    expect(describeParts(401)).toEqual(['summary@0', 'places@0', 'places@400', 'informational@0']);
  });

  it('adds no empty places part when the count is a multiple of 400', () => {
    expect(describeParts(800)).toEqual(['summary@0', 'places@0', 'places@400', 'informational@0']);
  });

  it('has no informational part for an invasive request', () => {
    expect(describeParts(401, [])).toEqual(['summary@0', 'places@0', 'places@400']);
  });

  it('starts each informational part at the number of species printed before it', () => {
    expect(describeParts(0, [[5, 9], [11], [12, 13]])).toEqual([
      'summary@0',
      'informational@0',
      'informational@2',
      'informational@3',
    ]);
  });

  it('prints a summary of more than 15k rows in windows of 15k, places then single observations', () => {
    expect(describeParts(20000, [[1]], 9000).filter((part) => part.startsWith('summary'))).toEqual([
      'summary@0',
      'summary@15000',
    ]);
    expect(describeParts(20000, [[1]], 10001).filter((part) => part.startsWith('summary'))).toEqual(
      ['summary@0', 'summary@15000', 'summary@30000'],
    );
  });
});

describe('chunkInformationalSpecies', () => {
  const forms = (count: number) => ({ forms: Array.from({ length: count }, () => ({})) });

  it('keeps an empty part when there are no single observations, so the heading still prints', () => {
    expect(chunkInformationalSpecies({})).toEqual([[]]);
  });

  it('fills a part up to 2,000 forms and never splits a species', () => {
    expect(chunkInformationalSpecies({ 1: forms(1500), 2: forms(500), 3: forms(1) })).toEqual([
      [1, 2],
      [3],
    ]);
    expect(chunkInformationalSpecies({ 1: forms(10), 2: forms(2073), 3: forms(5) })).toEqual([
      [1],
      [2],
      [3],
    ]);
  });
});

describe('summaryWindow', () => {
  it('keeps a summary of up to 15k rows whole', () => {
    expect(summaryWindow(0, 10000, 5000)).toMatchObject({ end: 15000, split: false });
  });

  it('opens the single observations in the window where the places end', () => {
    expect(summaryWindow(0, 20000, 100)).toMatchObject({ informationalStarts: false });
    expect(summaryWindow(15000, 20000, 100)).toMatchObject({
      end: 20100,
      informationalStarts: true,
      informationalOffset: 0,
    });
    expect(summaryWindow(30000, 20000, 20000)).toMatchObject({
      end: 40000,
      informationalStarts: false,
      informationalOffset: 10000,
    });
  });

  it('says "not found" for the single observations in the last window when there are none', () => {
    expect(summaryWindow(15000, 20000, 0)).toMatchObject({ informationalStarts: true });
    expect(summaryWindow(0, 20000, 0)).toMatchObject({ informationalStarts: false });
  });
});

type GenerateAndSavePdf = (this: unknown, ctx: unknown) => Promise<unknown>;

describe('generateAndSavePdf', () => {
  const { generateAndSavePdf } = JobsRequestsService.prototype as unknown as {
    generateAndSavePdf: GenerateAndSavePdf;
  };

  const run = async (
    placeCount: number,
    makePdf: (params: { url: string }) => Promise<unknown> = async () => Readable.from(['%PDF']),
    photographed = placeCount,
    extra: { informationalForms?: object; delError?: Error; merged?: NodeJS.ReadableStream } = {},
  ) => {
    process.env.JWT_MAPS_SECRET = 'test-secret';
    const refs = Array.from({ length: placeCount }, (_, index) => ({
      id: index + 1,
      hash: `h${index + 1}`,
    }));
    (getRequestData as jest.Mock).mockReset().mockResolvedValue({
      requestDate: '2026-01-01',
      previewScreenshotHash: 'preview',
      informationalForms: extra.informationalForms ?? {},
      isInvasive: false,
      systemNameFooter: 'Išrašas',
    });
    (getPlaceScreenshotRefs as jest.Mock).mockReset().mockResolvedValue(refs);
    const call = jest.fn(async (action: string, params?: unknown): Promise<unknown> => {
      if (action === 'jobs.saveScreenshot')
        return { hash: (params as { hash: string }).hash, url: 'late' };
      if (action === 'jobs.saveScreenshots')
        return (params as { places: Array<{ id: number; hash: string }> }).places.map(
          ({ id, hash }) => ({ hash, url: 'late', place: id }),
        );
      if (action === 'requests.resolve')
        return { id: 7, createdAt: '2026-01-01', createdBy: { id: 1 } };
      if (action === 'tools.makePdf') return makePdf(params as { url: string });
      if (action === 'tools.mergePdfs') return extra.merged ?? Readable.from(['%PDF merged']);
      if (action === 'minio.uploadFile') {
        const body = await readAll((params as { payload: NodeJS.ReadableStream }).payload);
        return { path: 'temp/part', presignedUrl: `http://minio.test/${body}`, url: 'http://file' };
      }
      return undefined;
    });
    const ctx = {
      params: { id: 7 },
      call,
      locals: {
        job: {
          id: 'job',
          getChildrenValues: async () => ({
            preview: { hash: 'preview', url: 'p' },
            places: refs
              .slice(0, photographed)
              .map(({ id, hash }) => ({ hash, url: 'u', place: id })),
          }),
        },
      },
    };
    const cacher = {
      set: jest.fn(),
      del: jest.fn(async () => {
        if (extra.delError) throw extra.delError;
      }),
    };
    const self = {
      broker: { cacher },
      logger: { warn: jest.fn() },
      printPdfInParts: (JobsRequestsService.prototype as unknown as { printPdfInParts: unknown })
        .printPdfInParts,
    };
    const result = generateAndSavePdf.call(self, ctx);
    return { call, cacher, result };
  };
  const calls = (call: jest.Mock, action: string) =>
    call.mock.calls.filter(([name]) => name === action);

  it('prints a PDF of up to 400 places in one go, as before', async () => {
    const { call, result } = await run(400);
    await result;

    expect(calls(call, 'tools.makePdf')).toHaveLength(1);
    expect(calls(call, 'tools.mergePdfs')).toHaveLength(0);
  });

  it('prints a larger PDF in parts and joins them', async () => {
    const { call, result } = await run(401);
    await result;

    const partUrls = calls(call, 'tools.makePdf').map(
      ([, params]) => (params as { url: string }).url,
    );
    expect(partUrls.map((url) => url.replace(/^.*&part=/, ''))).toEqual([
      'informational&offset=0',
      'summary&offset=0',
      'places&offset=0',
      'places&offset=400',
    ]);
    expect(calls(call, 'tools.makePdf')[0][1]).toMatchObject({
      footer: expect.not.stringContaining('pageNumber'),
    });
    expect(calls(call, 'tools.mergePdfs')[0][1]).toMatchObject({
      parts: Array(4).fill('http://minio.test/%PDF'),
      footer: expect.stringContaining('pageNumber'),
    });
    expect(calls(call, 'minio.removeFile')).toHaveLength(4);
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(1);
  });

  it('prints every part from one list of places, kept for longer than the print', async () => {
    const { cacher, result } = await run(401);
    await result;

    const [key, placeIds, ttl] = cacher.set.mock.calls.find(([name]) =>
      /^pdf\.places\./.test(name),
    );
    expect(placeIds).toEqual(Array.from({ length: 401 }, (_, index) => index + 1));
    expect(ttl).toBeGreaterThan(60 * 60);
    expect(cacher.set.mock.calls.every(([, , seconds]) => seconds === ttl)).toBe(true);
    const skey = key.replace('pdf.places.', '');
    expect(cacher.del).toHaveBeenCalledWith([
      `screenshots.${skey}`,
      key,
      `pdf.informational.${skey}`,
      `pdf.informationalRows.${skey}`,
    ]);
  });

  it('prints in parts a request whose summary outgrows one print, though its other parts fit', async () => {
    const { call, result } = await run(400, undefined, 400, {
      informationalForms: { 1: { hash: 'f1', forms: Array.from({ length: 14601 }, () => ({})) } },
    });
    await result;

    expect(calls(call, 'tools.mergePdfs')).toHaveLength(1);
  });

  it('prints in parts a request of few places but many single observations', async () => {
    const forms = (count: number) => Array.from({ length: count }, (_, index) => ({ id: index }));
    const { call, result } = await run(10, undefined, 10, {
      informationalForms: {
        1: { hash: 'f1', forms: forms(1500) },
        2: { hash: 'f2', forms: forms(1500) },
      },
    });
    await result;

    const partUrls = calls(call, 'tools.makePdf').map(([, params]) =>
      (params as { url: string }).url.replace(/^.*&part=/, ''),
    );
    expect(partUrls).toEqual([
      'informational&offset=0',
      'informational&offset=1',
      'summary&offset=0',
      'places&offset=0',
    ]);
  });

  it('prints the live single observations first, yet joins the parts in document order', async () => {
    const { call, result } = await run(401, async ({ url }) =>
      Readable.from([url.replace(/^.*&part=/, '')]),
    );
    await result;

    expect(calls(call, 'tools.mergePdfs')[0][1]).toMatchObject({
      parts: [
        'summary&offset=0',
        'places&offset=0',
        'places&offset=400',
        'informational&offset=0',
      ].map((part) => `http://minio.test/${part}`),
    });
  });

  it('photographs a place approved after the screenshots were taken instead of failing', async () => {
    const { call, result } = await run(3, undefined, 2);
    await result;

    expect(calls(call, 'jobs.saveScreenshots')).toEqual([
      [
        'jobs.saveScreenshots',
        { url: expect.any(String), places: [{ id: 3, hash: 'h3' }] },
        { timeout: 0, meta: { job: null } },
      ],
    ]);
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(1);
  });

  it('photographs a group of single observations approved after the screenshots were taken', async () => {
    const { call, result } = await run(1, undefined, 1, {
      informationalForms: { 3: { hash: 'forms-3', forms: [{ id: 30 }] } },
    });
    await result;

    expect(calls(call, 'jobs.saveScreenshot')).toEqual([
      [
        'jobs.saveScreenshot',
        {
          url: expect.stringContaining('informationalForm'),
          hash: 'forms-3',
          waitFor: '#image-canvas-0',
        },
        { timeout: 0, meta: { job: null } },
      ],
    ]);
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(1);
  });

  it('fails as before when more places lack a map than can have been approved meanwhile', async () => {
    const { call, result } = await run(300, undefined, 0);

    await expect(result).rejects.toThrow('Empty screenshots');
    expect(calls(call, 'jobs.saveScreenshots')).toHaveLength(0);
  });

  it('keeps a saved PDF when its snapshot cannot be removed', async () => {
    const { call, result } = await run(1, undefined, 1, { delError: new Error('redis down') });

    await expect(result).resolves.toMatchObject({ url: 'http://file' });
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(1);
  });

  it('gives every print its own snapshot, even two of one request in the same second', async () => {
    const first = await run(1);
    await first.result;
    const second = await run(1);
    await second.result;

    expect(first.cacher.set.mock.calls[0][0]).not.toBe(second.cacher.set.mock.calls[0][0]);
  });

  it('lets the other part of a batch finish before removing the printed parts', async () => {
    let printed = 0;
    const { call, result } = await run(401, async () => {
      printed += 1;
      if (printed === 3) throw new Error('print failed');
      if (printed === 4) await new Promise((resolve) => setTimeout(resolve, 20));
      return Readable.from(['%PDF']);
    });

    await expect(result).rejects.toThrow('print failed');
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls(call, 'minio.removeFile').length).toBe(calls(call, 'minio.uploadFile').length);
  });

  it('keeps the printed parts until tools has read the joined PDF to its end', async () => {
    const joined = new PassThrough();
    const { call, result } = await run(401, undefined, 401, { merged: joined });
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(calls(call, 'tools.mergePdfs')).toHaveLength(1);
    expect(calls(call, 'minio.removeFile')).toHaveLength(0);

    joined.end('%PDF merged %%EOF');
    await result;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls(call, 'minio.removeFile')).toHaveLength(4);
  });

  it('saves nothing and removes the printed parts when a part fails', async () => {
    let printed = 0;
    const { call, cacher, result } = await run(401, async () => {
      printed += 1;
      if (printed === 3) throw new Error('print failed');
      return Readable.from(['%PDF']);
    });

    await expect(result).rejects.toThrow('print failed');
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(0);
    expect(cacher.del).toHaveBeenCalledWith([
      expect.stringMatching(/^screenshots\./),
      expect.stringMatching(/^pdf\.places\./),
      expect.stringMatching(/^pdf\.informational\./),
      expect.stringMatching(/^pdf\.informationalRows\./),
    ]);
    expect(calls(call, 'minio.removeFile').length).toBe(calls(call, 'minio.uploadFile').length);
  });
});

describe('getRequestHtml', () => {
  const { getRequestHtml } = JobsRequestsService.prototype as unknown as {
    getRequestHtml: (this: unknown, ctx: unknown) => Promise<string>;
  };

  it('refuses to print single observations whose map the snapshot lacks', async () => {
    process.env.JWT_MAPS_SECRET = 'test-secret';
    const request = { id: 7, createdAt: '2026-01-01' };
    (getRequestData as jest.Mock).mockReset().mockResolvedValue({
      requestDate: '2026-01-01',
      places: [],
      informationalForms: { 3: { hash: 'forms-3', forms: [] } },
    });
    const cached: Record<string, unknown> = {
      'screenshots.k': { preview: 'p' },
      'pdf.places.k': [1],
      'pdf.informational.k': [[3]],
      'pdf.informationalRows.k': [],
    };
    const self = { broker: { cacher: { get: async (key: string) => cached[key] } } };
    const ctx = {
      params: {
        id: 7,
        secret: getRequestSecret(request as unknown as Parameters<typeof getRequestSecret>[0]),
        skey: 'k',
        part: 'informational',
      },
      meta: {},
      call: async () => request,
    };

    await expect(getRequestHtml.call(self, ctx)).rejects.toThrow('no map');
  });

  it('does not look for single observation maps an invasive extract never prints', async () => {
    process.env.JWT_MAPS_SECRET = 'test-secret';
    const request = { id: 7, createdAt: '2026-01-01' };
    (getRequestData as jest.Mock).mockReset().mockResolvedValue({
      requestDate: '2026-01-01',
      places: [],
      isInvasive: true,
      informationalForms: { 3: { hash: 'forms-3', forms: [] } },
    });
    const cached: Record<string, unknown> = {
      'screenshots.k': { preview: 'p' },
      'pdf.places.k': [],
      'pdf.informational.k': [],
      'pdf.informationalRows.k': [],
    };
    const self = { broker: { cacher: { get: async (key: string) => cached[key] } } };
    const ctx = {
      params: {
        id: 7,
        secret: getRequestSecret(request as unknown as Parameters<typeof getRequestSecret>[0]),
        skey: 'k',
      },
      meta: {},
      call: async () => request,
    };

    await expect(getRequestHtml.call(self, ctx)).rejects.not.toThrow('no map');
  });
});
