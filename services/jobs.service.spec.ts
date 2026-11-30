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

describe('screenshot actions', () => {
  const actions = createJobsService().schema.actions as Record<
    string,
    { visibility?: string; params: Record<string, unknown> }
  >;

  it('keeps the screenshot actions off the API gateway', () => {
    expect(actions.saveScreenshot.visibility).toBe('protected');
    expect(actions.saveScreenshots.visibility).toBe('protected');
  });

  it('accepts only an md5 as the object name of a screenshot', () => {
    const placeHash = (
      actions.saveScreenshots.params.places as {
        items: { props: { hash: { pattern: RegExp } } };
      }
    ).items.props.hash.pattern;
    const singleHash = (actions.saveScreenshot.params.hash as { pattern: RegExp }).pattern;

    for (const pattern of [placeHash, singleHash]) {
      expect(pattern.test('0cc175b9c0f1b6a831c399e269772661')).toBe(true);
      expect(pattern.test('../uploads/forms/x')).toBe(false);
    }
  });
});

describe('saveScreenshot', () => {
  const { saveScreenshot } = JobsService.prototype as unknown as {
    saveScreenshot: (this: unknown, ctx: unknown) => Promise<{ url: string }>;
  };

  it('takes the map again even when one is stored under its hash', async () => {
    const hash = '0cc175b9c0f1b6a831c399e269772661';
    const call = jest.fn(async (action: string) => {
      if (action === 'minio.fileStat')
        return { exists: true, lastModified: new Date(), presignedUrl: 'url-stored' };
      if (action === 'tools.makeScreenshot')
        return {
          read: jest
            .fn()
            .mockResolvedValueOnce({ value: Buffer.from('jpeg'), done: false })
            .mockResolvedValue({ done: true }),
        };
    });
    const ctx = {
      params: { url: 'http://maps.test/rusys?request=7', hash, waitFor: '#image-canvas-0' },
      locals: { job: { id: '1', updateProgress: jest.fn() } },
      call,
    };

    await saveScreenshot.call(createJobsService(), ctx);

    expect(call).toHaveBeenCalledWith('tools.makeScreenshot', expect.anything());
    expect(call).toHaveBeenCalledWith('minio.uploadFile', expect.anything(), expect.anything());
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
      { hash: 'h1', url: 'url-h1', place: 1 },
      { hash: 'h2', url: 'url-h2', place: 2 },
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

  it('rejects a batch that returns fewer images than places, uploading nothing', async () => {
    const { call, result } = run(new Set(), async () => ({ images: ['only-one'] }));

    await expect(result).rejects.toThrow('1 screenshots for 2 places');
    expect(call).not.toHaveBeenCalledWith('minio.uploadFile', expect.anything(), expect.anything());
  });

  it('rejects the chunk when tools fails, uploading nothing', async () => {
    const { call, result } = run(new Set(), async () => {
      throw new Error('Screenshot batch failed with 400');
    });

    await expect(result).rejects.toThrow('400');
    expect(call).not.toHaveBeenCalledWith('minio.uploadFile', expect.anything(), expect.anything());
  });
});
