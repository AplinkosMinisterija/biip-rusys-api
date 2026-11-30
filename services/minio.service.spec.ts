import type { ServiceBroker } from 'moleculer';
import type MinioService from './minio.service';

type PartSizer = { client: { calculatePartSize: (size: number) => number } };

const TEST_ENV: Record<string, string> = {
  MINIO_ENDPOINT: 'minio.test',
  MINIO_PORT: '9000',
  MINIO_ACCESSKEY: 'key',
  MINIO_SECRETKEY: 'secret',
};

// Settings are read when the module loads, so it is loaded again, with its own moleculer, per env.
const createMinioService = (): PartSizer => {
  const original = Object.fromEntries(Object.keys(TEST_ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, TEST_ENV);

  let service: unknown;
  jest.isolateModules(() => {
    const moleculer = jest.requireActual<{ ServiceBroker: typeof ServiceBroker }>('moleculer');
    const { default: Service } =
      jest.requireActual<{ default: typeof MinioService }>('./minio.service');
    service = new moleculer.ServiceBroker({ logger: false }).createService(Service);
  });

  for (const [key, value] of Object.entries(original)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return service as PartSizer;
};

describe('minio client', () => {
  it('uploads a stream of unknown size in 64 MB parts, not in parts sized for a 5 TiB object', () => {
    const { client } = createMinioService();

    expect(client.calculatePartSize(5 * 1024 ** 4)).toBe(64 * 1024 * 1024);
  });
});
