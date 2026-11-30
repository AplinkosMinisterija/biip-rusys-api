'use strict';

import moleculer, { Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';
import moment from 'moment';
import { Readable } from 'stream';
import BullMqMixin from '../mixins/bullmq.mixin';
import { toReadableStream } from '../utils/functions';

const screenshotConcurrency = Number.parseInt(process.env.SCREENSHOT_CONCURRENCY || '', 10);
const SCREENSHOT_FOLDER = 'temp/screenshots';
const SCREENSHOT_REUSE_DAYS = 5;
const SCREENSHOT_HASH = { type: 'string', pattern: /^[a-f0-9]{32}$/ };

@Service({
  name: 'jobs',
  mixins: [BullMqMixin],
  settings: {
    bullmq: {
      worker: { concurrency: screenshotConcurrency > 0 ? screenshotConcurrency : 5 },
      job: {
        attempts: 10,
        backoff: 1000,
      },
    },
  },
})
export default class JobsService extends moleculer.Service {
  @Action({
    queue: true,
    visibility: 'protected',
    params: {
      url: 'string',
      hash: SCREENSHOT_HASH,
      data: {
        type: 'object',
        optional: true,
      },
      waitFor: {
        type: 'string',
        optional: true,
      },
    },
    timeout: 0,
  })
  async saveScreenshot(
    ctx: Context<{
      url: string;
      hash: string;
      waitFor: string;
      data: { [key: string]: any };
    }>,
  ) {
    const { url, hash, data, waitFor } = ctx.params;
    const { job } = ctx.locals;

    let screenshotUrl = await this.cachedScreenshotUrl(ctx, hash);

    job.updateProgress(50);

    if (!screenshotUrl) {
      const screenshot = await ctx.call('tools.makeScreenshot', {
        url,
        waitFor,
        stream: true,
      });

      await this.uploadScreenshot(ctx, toReadableStream(screenshot), hash);

      screenshotUrl = await this.cachedScreenshotUrl(ctx, hash);
      if (!screenshotUrl) {
        throw new Error('Screenshot is emtpy');
      }
    }

    job.updateProgress(100);

    return {
      job: job.id,
      url: screenshotUrl || '',
      hash,
      data: data || {},
    };
  }

  @Action({
    queue: true,
    visibility: 'protected',
    params: {
      url: 'string',
      places: {
        type: 'array',
        min: 1,
        items: { type: 'object', props: { id: 'number', hash: SCREENSHOT_HASH } },
      },
    },
    timeout: 0,
  })
  async saveScreenshots(
    ctx: Context<{ url: string; places: Array<{ id: number; hash: string }> }>,
  ): Promise<Array<{ hash: string; url: string; place: number }>> {
    const { url, places } = ctx.params;

    const cached = await Promise.all(places.map(({ hash }) => this.cachedScreenshotUrl(ctx, hash)));
    const missing = places.filter((_, index) => !cached[index]);

    if (missing.length) {
      const { images } = await ctx.call<{ images: string[] }, { url: string; items: object[] }>(
        'tools.makeScreenshots',
        {
          url: `${url}&batch=1&place=${missing[0].id}`,
          items: missing.map(({ id }) => ({ place: id })),
        },
      );

      if (images?.length !== missing.length) {
        throw new Error(
          `tools returned ${images?.length} screenshots for ${missing.length} places`,
        );
      }

      for (const [index, { hash }] of missing.entries()) {
        await this.uploadScreenshot(ctx, Readable.from(Buffer.from(images[index], 'base64')), hash);
      }
    }

    ctx.locals.job?.updateProgress(100);

    return Promise.all(
      places.map(async ({ id, hash }, index) => {
        const screenshotUrl = cached[index] || (await this.cachedScreenshotUrl(ctx, hash));
        if (!screenshotUrl) throw new Error(`Screenshot ${hash} is empty`);
        return { hash, url: screenshotUrl, place: id };
      }),
    );
  }

  @Method
  async cachedScreenshotUrl(ctx: Context, hash: string): Promise<string | undefined> {
    if (!hash) return;

    const fileData: { exists?: boolean; lastModified?: Date; presignedUrl?: string } =
      await ctx.call('minio.fileStat', { objectName: `${SCREENSHOT_FOLDER}/${hash}.jpeg` });

    if (!fileData?.exists) return;

    const uploadedBeforeDays = moment().diff(moment(fileData.lastModified), 'days');

    if (uploadedBeforeDays > SCREENSHOT_REUSE_DAYS) return;

    return fileData.presignedUrl;
  }

  @Method
  uploadScreenshot(ctx: Context, payload: NodeJS.ReadableStream, hash: string) {
    return ctx.call(
      'minio.uploadFile',
      {
        payload,
        folder: SCREENSHOT_FOLDER,
        name: hash,
        isPrivate: true,
      },
      {
        meta: {
          mimetype: 'image/jpeg',
          filename: 'screenshot.jpeg',
        },
      },
    );
  }
}
