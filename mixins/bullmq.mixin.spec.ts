type FailedListener = (job: unknown, err: Error) => void;
const failedListeners: FailedListener[] = [];

jest.mock('bullmq', () => ({
  ...jest.requireActual('bullmq'),
  Worker: jest.fn().mockImplementation(() => ({
    on: (event: string, listener: FailedListener) => {
      if (event === 'failed') failedListeners.push(listener);
    },
    close: jest.fn(),
  })),
  QueueEvents: jest.fn().mockImplementation(() => ({ on: jest.fn(), close: jest.fn() })),
  Queue: jest.fn().mockImplementation(() => ({ getJob: jest.fn(), close: jest.fn() })),
}));

import { ServiceBroker } from 'moleculer';
import BullMqMixin from './bullmq.mixin';

describe('BullMqMixin worker', () => {
  const announced = async (job: unknown, message = 'print failed') => {
    const broker = new ServiceBroker({ logger: false });
    Object.assign(broker, { cacher: { client: { options: {} } } });
    broker.createService({
      name: 'docs',
      mixins: [BullMqMixin],
      actions: { make: { queue: true, handler: () => undefined } },
    });
    const emitted: unknown[] = [];
    broker.emit = jest.fn(async (event: string, payload: unknown) => {
      if (event === 'jobs.exhausted') emitted.push(payload);
    }) as unknown as ServiceBroker['emit'];
    failedListeners.length = 0;
    await broker.start();
    failedListeners[0](job, new Error(message));
    await broker.stop();
    return emitted;
  };
  const job = (attemptsMade: number, attempts?: number) => ({
    name: 'make',
    attemptsMade,
    opts: { attempts },
    data: { params: { id: 42 } },
  });

  it('announces a job that failed its last attempt', async () => {
    expect(await announced(job(5, 5))).toEqual([{ action: 'docs.make', params: { id: 42 } }]);
  });

  it('stays quiet while BullMQ will still retry the job', async () => {
    expect(await announced(job(4, 5))).toEqual([]);
  });

  it('treats a job without attempts as having one', async () => {
    expect(await announced(job(1))).toHaveLength(1);
  });

  it('announces a job failed for stalling, which never reaches the processor again', async () => {
    expect(await announced(job(2, 5), 'job stalled more than allowable limit')).toHaveLength(1);
  });
});
