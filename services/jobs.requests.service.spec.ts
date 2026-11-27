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
import JobsRequestsService, {
  findEmptyScreenshots,
  getRequestPdfData,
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

  it('renders the whole document when no part is asked for', async () => {
    const data = await getRequestPdfData(ctx, 7);

    expect(data).toMatchObject({
      sections: { summary: true, places: true, informational: true },
      placesOffset: 0,
    });
    expect(getRequestData).toHaveBeenCalledWith(ctx, 7);
  });

  it('loads only the places of a places part', async () => {
    const data = await getRequestPdfData(ctx, 7, 'places', 400);

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, {
      loadLegend: false,
      loadInformationalForms: false,
      placesRange: { offset: 400, limit: 400 },
    });
    expect(data).toMatchObject({ sections: { places: true }, placesOffset: 400 });
  });

  it('gives the summary every place as a table row, without their forms', async () => {
    const data = await getRequestPdfData(ctx, 7, 'summary');

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, { loadPlaces: false });
    expect(data).toMatchObject({ sections: { summary: true }, places: [{ placeCode: 'RAD-1' }] });
  });

  it('loads no places for the informational part', async () => {
    const data = await getRequestPdfData(ctx, 7, 'informational');

    expect(getRequestData).toHaveBeenCalledWith(ctx, 7, { loadPlaces: false, loadLegend: false });
    expect(data).toMatchObject({ sections: { informational: true }, places: [] });
  });
});
