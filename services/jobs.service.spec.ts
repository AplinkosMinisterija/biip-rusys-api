import { ServiceBroker } from 'moleculer';
import JobsService from './jobs.service';

const createJobsService = (Service: typeof JobsService = JobsService) => {
  const broker = new ServiceBroker({ logger: false });
  // The mixin only reads the connection options here; nothing connects until the broker starts.
  Object.assign(broker, { cacher: { client: { options: {} } } });
  return broker.createService(Service);
};

const workerConcurrencyWith = (value: string | undefined) => {
  const original = process.env.SCREENSHOT_CONCURRENCY;
  if (value === undefined) delete process.env.SCREENSHOT_CONCURRENCY;
  else process.env.SCREENSHOT_CONCURRENCY = value;

  let concurrency: unknown;
  jest.isolateModules(() => {
    const { default: Isolated } =
      jest.requireActual<{ default: typeof JobsService }>('./jobs.service');
    concurrency = createJobsService(Isolated).settings.bullmq.worker.concurrency;
  });

  if (original === undefined) delete process.env.SCREENSHOT_CONCURRENCY;
  else process.env.SCREENSHOT_CONCURRENCY = original;
  return concurrency;
};

describe('jobs service', () => {
  it('reads screenshot concurrency from SCREENSHOT_CONCURRENCY', () => {
    expect(workerConcurrencyWith('8')).toBe(8);
    expect(workerConcurrencyWith(undefined)).toBe(5);
  });

  it('keeps 5 when SCREENSHOT_CONCURRENCY is not a positive number', () => {
    expect(workerConcurrencyWith('-1')).toBe(5);
    expect(workerConcurrencyWith('abc')).toBe(5);
  });
});

type SaveScreenshots = (
  this: unknown,
  ctx: {
    params: { url: string; places: Array<{ id: number; hash: string }> };
    locals: { job: { id: string; updateProgress: jest.Mock } };
    call: jest.Mock;
  },
) => Promise<Array<{ hash: string; url: string }>>;

describe('saveScreenshots', () => {
  const { saveScreenshots } = JobsService.prototype as unknown as {
    saveScreenshots: SaveScreenshots;
  };
  const places = [
    { id: 1, hash: 'h1' },
    { id: 2, hash: 'h2' },
  ];

  const run = (stored: Set<string>, tools: () => Promise<unknown>) => {
    const call = jest.fn(async (action: string, params: Record<string, string>) => {
      if (action === 'minio.fileStat') {
        const hash = params.objectName.replace(/^.*\//, '').replace('.jpeg', '');
        return stored.has(hash)
          ? { exists: true, lastModified: new Date(), presignedUrl: `url-${hash}` }
          : { exists: false };
      }
      if (action === 'tools.makeScreenshots') return tools();
      if (action === 'minio.uploadFile') stored.add(params.name);
    });
    const ctx = {
      params: { url: 'http://maps.test/rusys?screenshot=1', places },
      locals: { job: { id: '1', updateProgress: jest.fn() } },
      call,
    };
    return { call, result: saveScreenshots.call(createJobsService(), ctx) };
  };

  it('photographs only the places that are not cached', async () => {
    const { call, result } = run(new Set(['h1']), async () => ({
      images: [Buffer.from('jpeg').toString('base64')],
    }));

    await expect(result).resolves.toEqual([
      { hash: 'h1', url: 'url-h1' },
      { hash: 'h2', url: 'url-h2' },
    ]);
    expect(call).toHaveBeenCalledWith('tools.makeScreenshots', {
      url: 'http://maps.test/rusys?screenshot=1&batch=1&place=2',
      items: [{ place: 2 }],
    });
  });

  it('asks tools nothing when every place is cached', async () => {
    const { call, result } = run(new Set(['h1', 'h2']), async () => ({ images: [] }));

    await result;
    expect(call).not.toHaveBeenCalledWith('tools.makeScreenshots', expect.anything());
  });

  it('rejects the chunk when tools fails, uploading nothing', async () => {
    const { call, result } = run(new Set(), async () => {
      throw new Error('Screenshot batch failed with 400');
    });

    await expect(result).rejects.toThrow('400');
    expect(call).not.toHaveBeenCalledWith('minio.uploadFile', expect.anything(), expect.anything());
  });
});
