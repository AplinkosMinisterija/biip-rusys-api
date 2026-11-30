jest.mock('../utils/pdf/requests', () => ({
  PDF_PART_PLACES: 400,
  getRequestData: jest.fn(),
  getPlaceScreenshotRefs: jest.fn(),
  getPlaceTableRows: jest.fn(),
  REQUEST_PDF_PARTS: ['summary', 'places', 'informational'],
  getMapsSearchParams: jest.fn().mockResolvedValue(new URLSearchParams()),
}));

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
import { Readable } from 'stream';
import JobsRequestsService, {
  findEmptyScreenshots,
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
    (getRequestData as jest.Mock)
      .mockReset()
      .mockResolvedValue({ requestDate: '2026-01-01', translates: {} });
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
    const data = await getRequestPdfData(ctx, 7, 'summary', 0, [3, 1]);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, { loadPlaces: false });
    expect(getPlaceTableRows).toHaveBeenCalledWith(ctx, 7, {
      date: '2026-01-01',
      translatesAndFormTypes: {},
      placeIds: [3, 1],
    });
    expect(data).toMatchObject({ sections: { summary: true }, places: [{ placeCode: 'RAD-1' }] });
  });

  it('refuses a part without the snapshot its neighbours are printed from', async () => {
    await expect(getRequestPdfData(ctx, 7, 'places', 0)).rejects.toThrow('snapshot');
    await expect(getRequestPdfData(ctx, 7, 'summary')).rejects.toThrow('snapshot');
  });

  it('loads no places for the informational part', async () => {
    const data = await getRequestPdfData(ctx, 7, 'informational');

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, { loadPlaces: false, loadLegend: false });
    expect(data).toMatchObject({ sections: { informational: true }, places: [] });
  });
});

describe('listPdfParts', () => {
  const describeParts = (placesCount: number, withInformational: boolean) =>
    listPdfParts(placesCount, withInformational).map(({ part, offset }) => `${part}@${offset}`);

  it('splits the places 400 at a time after the summary, then the informational forms', () => {
    expect(describeParts(401, true)).toEqual([
      'summary@0',
      'places@0',
      'places@400',
      'informational@0',
    ]);
  });

  it('adds no empty places part when the count is a multiple of 400', () => {
    expect(describeParts(800, true)).toEqual([
      'summary@0',
      'places@0',
      'places@400',
      'informational@0',
    ]);
  });

  it('has no informational part for an invasive request', () => {
    expect(describeParts(401, false)).toEqual(['summary@0', 'places@0', 'places@400']);
  });
});

type GenerateAndSavePdf = (this: unknown, ctx: unknown) => Promise<unknown>;

describe('generateAndSavePdf', () => {
  const { generateAndSavePdf } = JobsRequestsService.prototype as unknown as {
    generateAndSavePdf: GenerateAndSavePdf;
  };

  const run = async (
    placeCount: number,
    makePdf: () => Promise<unknown> = async () => Readable.from(['%PDF']),
    photographed = placeCount,
  ) => {
    process.env.JWT_MAPS_SECRET = 'test-secret';
    const refs = Array.from({ length: placeCount }, (_, index) => ({
      id: index + 1,
      hash: `h${index + 1}`,
    }));
    (getRequestData as jest.Mock).mockReset().mockResolvedValue({
      requestDate: '2026-01-01',
      previewScreenshotHash: 'preview',
      informationalForms: {},
      isInvasive: false,
      systemNameFooter: 'Išrašas',
    });
    (getPlaceScreenshotRefs as jest.Mock).mockReset().mockResolvedValue(refs);
    const call = jest.fn(async (action: string, params?: unknown): Promise<unknown> => {
      if (action === 'jobs.saveScreenshots')
        return (params as { places: Array<{ id: number; hash: string }> }).places.map(
          ({ id, hash }) => ({ hash, url: 'late', place: id }),
        );
      if (action === 'requests.resolve')
        return { id: 7, createdAt: '2026-01-01', createdBy: { id: 1 } };
      if (action === 'tools.makePdf') return makePdf();
      if (action === 'tools.mergePdfs') return Readable.from(['%PDF merged']);
      if (action === 'minio.uploadFile')
        return { path: 'temp/part', presignedUrl: 'http://minio.test/part', url: 'http://file' };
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
    const cacher = { set: jest.fn(), del: jest.fn() };
    const self = {
      broker: { cacher },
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
      'summary&offset=0',
      'places&offset=0',
      'places&offset=400',
      'informational&offset=0',
    ]);
    expect(calls(call, 'tools.makePdf')[0][1]).toMatchObject({
      footer: expect.not.stringContaining('pageNumber'),
    });
    expect(calls(call, 'tools.mergePdfs')[0][1]).toMatchObject({
      parts: Array(4).fill('http://minio.test/part'),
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
    expect(cacher.del).toHaveBeenCalledWith([key.replace('pdf.places.', 'screenshots.'), key]);
  });

  it('photographs a place approved after the screenshots were taken instead of failing', async () => {
    const { call, result } = await run(3, undefined, 2);
    await result;

    expect(calls(call, 'jobs.saveScreenshots')).toEqual([
      [
        'jobs.saveScreenshots',
        { url: expect.any(String), places: [{ id: 3, hash: 'h3' }] },
        { timeout: 0 },
      ],
    ]);
    expect(calls(call, 'requests.saveGeneratedPdf')).toHaveLength(1);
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
    ]);
    expect(calls(call, 'minio.removeFile').length).toBe(calls(call, 'minio.uploadFile').length);
  });
});
