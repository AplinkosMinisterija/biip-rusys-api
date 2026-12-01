'use strict';

import { randomUUID } from 'crypto';
import _ from 'lodash';
import moleculer, { Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';
import moment from 'moment';
import { finished, PassThrough, Readable } from 'stream';
import BullMqMixin from '../mixins/bullmq.mixin';
import { FILE_TYPES, throwNotFoundError, throwValidationError } from '../types';
import type { FileUploadResponse } from './minio.service';
import { toHmacHash } from '../utils/functions';
import { getTemplateHtml } from '../utils/html';
import {
  getInformationalForms,
  getMapsSearchParams,
  getPlaces,
  getPlaceScreenshotRefs,
  getPlaceTableRows,
  getRequestData,
  PDF_PART_PLACES,
  REQUEST_PDF_PARTS,
  RequestPdfPart,
} from '../utils/pdf/requests';
import {
  chunkInformationalSpecies,
  InformationalListRow,
  PDF_PART_SUMMARY_ROWS,
  summaryWindow,
  toInformationalListRows,
} from '../utils/pdf/parts';
import { getObservationFormProperties, getRequestFolderName, LKS_94_CRS } from '../utils/requests';
import { placeScreenshotKey } from '../utils/screenshots';
import { AuthType } from './api.service';
import { Request } from './requests.service';
import { Tenant } from './tenants.service';
import { User } from './users.service';

export function getRequestSecret(request: Request) {
  // Keyed: `id` is enumerable and `createdAt` is public, so an unkeyed digest is forgeable.
  return toHmacHash(
    `id=${request.id}&date=${moment(request.createdAt).format('YYYYMMDDHHmmss')}`,
    process.env.JWT_MAPS_SECRET,
  );
}
const PLACE_SCREENSHOT_CHUNK = 25;

// BullMQ reads rdof and retries from each child's own options; without rdof a failed child strands the parent.
const SCREENSHOT_JOB_OPTIONS = {
  removeDependencyOnFailure: true,
  attempts: 3,
  backoff: { type: 'exponential', delay: 2000 },
};

// A place's hash can change while its PDF is being made, so its image is looked up by place.
export function toScreenshotsByHash(values: unknown[]): Record<string, string> {
  const byHash: Record<string, string> = {};
  for (const { hash, url, place } of values.flat() as Array<{
    hash: string;
    url: string;
    place?: number;
  }>) {
    byHash[place ? placeScreenshotKey(place) : hash] = url;
  }
  return byHash;
}

export function findEmptyScreenshots(
  requestData: {
    previewScreenshotHash: string;
    places: Array<{ id: number }>;
    informationalForms: Record<string, { hash: string; forms?: Array<{ id: number }> }>;
  },
  screenshots: Record<string, string>,
) {
  const empty: { request?: boolean; places?: number[]; informationalForms?: number[][] } = {};

  if (requestData.places.length && !screenshots[requestData.previewScreenshotHash]) {
    empty.request = true;
  }

  const places = requestData.places.filter(({ id }) => !screenshots[placeScreenshotKey(id)]);
  if (places.length) empty.places = places.map(({ id }) => id);

  const forms = Object.values(requestData.informationalForms).filter(
    ({ hash }) => !screenshots[hash],
  );
  if (forms.length) empty.informationalForms = forms.map((item) => item.forms?.map((f) => f.id));

  return empty;
}

function requireSnapshot<T>(snapshot: T | undefined, part: RequestPdfPart) {
  if (!snapshot) throw new Error(`A ${part} part is printed only from its PDF's snapshot`);
  return snapshot;
}

function informationalChunkAt(chunks: number[][], offset: number) {
  let start = 0;
  for (const chunk of chunks) {
    if (start === offset) return chunk;
    start += chunk.length;
  }
  throw new Error(`No informational part starts at species ${offset}`);
}

export async function getRequestPdfData(
  ctx: Context,
  id: number,
  part?: RequestPdfPart,
  offset = 0,
  placeIds?: number[],
  informationalChunks?: number[][],
  informationalRows?: InformationalListRow[],
) {
  if (part === 'summary') {
    const snapshot = requireSnapshot(placeIds, part);
    const listRows = requireSnapshot(informationalRows, part);
    const summary = summaryWindow(offset, snapshot.length, listRows.length);
    const data = await getRequestData(ctx, id, {
      loadPlaces: false,
      loadInformationalForms: false,
      loadLegend: offset === 0,
    });
    const placeIdsInWindow = snapshot.slice(offset, summary.end);
    const places = placeIdsInWindow.length
      ? await getPlaceTableRows(ctx, id, {
          date: data.requestDate,
          translatesAndFormTypes: data.translates,
          placeIds: placeIdsInWindow,
        })
      : [];
    return {
      ...data,
      places,
      informationalRows: listRows.slice(
        summary.informationalOffset,
        Math.max(0, summary.end - snapshot.length),
      ),
      summary,
      sections: { summary: true },
      placesOffset: 0,
      informationalOffset: 0,
    };
  }

  if (part === 'places') {
    const snapshot = requireSnapshot(placeIds, part);
    const data = await getRequestData(ctx, id, {
      loadLegend: false,
      loadInformationalForms: false,
      placeIds: snapshot.slice(offset, offset + PDF_PART_PLACES),
    });
    return { ...data, sections: { places: true }, placesOffset: offset, informationalOffset: 0 };
  }

  if (part === 'informational') {
    const chunks = requireSnapshot(informationalChunks, part);
    const species = informationalChunkAt(chunks, offset);
    const data = await getRequestData(ctx, id, {
      loadPlaces: false,
      loadLegend: false,
      informationalSpecies: species,
    });
    // A species left without forms would close up the numbering and could print an empty part.
    const gone = species.filter((speciesId) => !data.informationalForms?.[speciesId]);
    if (gone.length) {
      throw new Error(`Species ${gone.join(', ')} have no single observations since the snapshot`);
    }
    return {
      ...data,
      places: [] as typeof data.places,
      sections: { informational: true },
      placesOffset: 0,
      informationalOffset: offset,
    };
  }

  const data = placeIds
    ? await getRequestData(ctx, id, { placeIds })
    : await getRequestData(ctx, id);
  const rows = data.isInvasive ? [] : toInformationalListRows(data.informationalForms);
  return {
    ...data,
    informationalRows: rows,
    summary: summaryWindow(0, data.places.length, rows.length),
    sections: { summary: true, places: true, informational: true },
    placesOffset: 0,
    informationalOffset: 0,
  };
}

function mapsUrl(params: URLSearchParams) {
  const mapHost = process.env.MAPS_HOST || 'https://maps.biip.lt';
  return `${mapHost}/rusys?${params.toString()}`;
}

function informationalFormsUrl(params: URLSearchParams, forms: Array<{ id: number }>) {
  const withForms = new URLSearchParams(params);
  withForms.set('informationalForm', JSON.stringify({ $in: forms.map((form) => form.id).sort() }));
  return mapsUrl(withForms);
}

// More places than this without a map means the screenshot jobs failed, not that places were approved meanwhile.
const LATE_PLACES_LIMIT = 250;

// What was approved while the screenshots were taken is in the PDF without a map yet.
async function photographLateMaps(
  ctx: Context,
  places: Array<{ id: number; hash: string }>,
  informationalForms: Record<string, { hash: string; forms: Array<{ id: number }> }>,
  screenshotsByHash: Record<string, string>,
) {
  const latePlaces = places.filter(({ id }) => !screenshotsByHash[placeScreenshotKey(id)]);
  const lateForms = Object.values(informationalForms).filter(
    ({ hash }) => !screenshotsByHash[hash],
  );
  if (latePlaces.length > LATE_PLACES_LIMIT || (!latePlaces.length && !lateForms.length)) return;

  const params = await getMapsSearchParams(ctx);
  // Inherited, the PDF job's meta would let each screenshot set that job's progress.
  const opts = { timeout: 0, meta: { job: null as null } };
  for (const chunk of _.chunk(latePlaces, PLACE_SCREENSHOT_CHUNK)) {
    const taken = await ctx.call(
      'jobs.saveScreenshots',
      { url: mapsUrl(params), places: chunk },
      opts,
    );
    Object.assign(screenshotsByHash, toScreenshotsByHash([taken]));
  }
  for (const { hash, forms } of lateForms) {
    const url = informationalFormsUrl(params, forms);
    const taken = await ctx.call(
      'jobs.saveScreenshot',
      { url, hash, waitFor: '#image-canvas-0' },
      opts,
    );
    Object.assign(screenshotsByHash, toScreenshotsByHash([taken]));
  }
}

const PDF_PARTS_AT_ONCE = 2;
// The cacher's own 1 hour would expire mid-print: tens of thousands of places print for hours.
const PDF_SNAPSHOT_TTL = 24 * 60 * 60;
// The bucket expires this prefix after 7 days, which is also the presigned url's life.
const PDF_PART_FOLDER = 'temp';

export function listPdfParts(
  placesCount: number,
  informationalChunks: number[][],
  informationalRowsCount: number,
) {
  const parts: Array<{ part: RequestPdfPart; offset: number }> = [{ part: 'summary', offset: 0 }];
  const summaryRows = placesCount + informationalRowsCount;
  if (summaryRows > PDF_PART_SUMMARY_ROWS) {
    for (
      let offset = PDF_PART_SUMMARY_ROWS;
      offset < summaryRows;
      offset += PDF_PART_SUMMARY_ROWS
    ) {
      parts.push({ part: 'summary', offset });
    }
  }
  for (let offset = 0; offset < placesCount; offset += PDF_PART_PLACES) {
    parts.push({ part: 'places', offset });
  }
  let species = 0;
  for (const chunk of informationalChunks) {
    parts.push({ part: 'informational', offset: species });
    species += chunk.length;
  }
  return parts;
}

@Service({
  name: 'jobs.requests',
  mixins: [BullMqMixin],
  settings: {
    bullmq: {
      worker: { concurrency: 5 },
      job: {
        attempts: 5,
        backoff: 500,
      },
    },
  },
})
export default class JobsRequestsService extends moleculer.Service {
  @Action({
    queue: true,
    params: {
      id: 'number',
    },
    timeout: 0,
  })
  async generateAndSavePdf(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    const { job } = ctx.locals;

    const request: Request = await ctx.call('requests.resolve', {
      id,
      populate: 'createdBy,tenant',
    });

    const childrenValues = await job.getChildrenValues();

    const screenshotsByHash = toScreenshotsByHash(Object.values(childrenValues));

    const requestData = await getRequestData(ctx, id, { loadPlaces: false, loadLegend: false });
    const places = await getPlaceScreenshotRefs(ctx, id, requestData.requestDate);

    await photographLateMaps(ctx, places, requestData.informationalForms, screenshotsByHash);

    const placesCount = places.length;
    const informationalFormsCount = Object.keys(requestData?.informationalForms)?.length || 0;

    const emptyScreenshots = findEmptyScreenshots({ ...requestData, places }, screenshotsByHash);

    if (Object.keys(emptyScreenshots).length) {
      throwValidationError('Empty screenshots', {
        request: id,
        emptyScreenshots,
        screenshotsCount: placesCount + informationalFormsCount + placesCount ? 1 : 0,
      });
    }

    const screenshotsHash = randomUUID();

    const screenshotsKey = `screenshots.${screenshotsHash}`;
    const placesKey = `pdf.places.${screenshotsHash}`;
    const informationalKey = `pdf.informational.${screenshotsHash}`;
    const informationalRowsKey = `pdf.informationalRows.${screenshotsHash}`;
    const informationalChunks = requestData.isInvasive
      ? []
      : chunkInformationalSpecies(requestData.informationalForms);
    const informationalRows = requestData.isInvasive
      ? []
      : toInformationalListRows(requestData.informationalForms);
    await this.broker.cacher.set(screenshotsKey, screenshotsByHash, PDF_SNAPSHOT_TTL);
    await this.broker.cacher.set(
      placesKey,
      places.map((place) => place.id),
      PDF_SNAPSHOT_TTL,
    );
    await this.broker.cacher.set(informationalKey, informationalChunks, PDF_SNAPSHOT_TTL);
    await this.broker.cacher.set(informationalRowsKey, informationalRows, PDF_SNAPSHOT_TTL);

    const secret = getRequestSecret(request);

    const footerHtml = (numbers?: 'none' | 'only') =>
      getTemplateHtml('footer.ejs', { id, systemName: requestData.systemNameFooter, numbers });
    const htmlUrl = (query = '') =>
      `${process.env.SERVER_HOST}/jobs/requests/${id}/html?secret=${secret}&skey=${screenshotsHash}${query}`;

    try {
      const pdf: NodeJS.ReadableStream =
        placesCount <= PDF_PART_PLACES &&
        informationalChunks.length <= 1 &&
        placesCount + informationalRows.length <= PDF_PART_SUMMARY_ROWS
          ? await ctx.call('tools.makePdf', { url: htmlUrl(), footer: footerHtml() })
          : await this.printPdfInParts(
              ctx,
              id,
              listPdfParts(placesCount, informationalChunks, informationalRows.length),
              htmlUrl,
              footerHtml,
            );

      const folder = getRequestFolderName(
        request.createdBy as unknown as User,
        request.tenant as Tenant,
      );

      const result: FileUploadResponse = await ctx.call(
        'minio.uploadFile',
        {
          payload: pdf,
          folder,
          isPrivate: true,
          types: FILE_TYPES,
        },
        {
          meta: {
            mimetype: 'application/pdf',
            filename: `israsas-${request.id}.pdf`,
          },
        },
      );

      await ctx.call('requests.saveGeneratedPdf', {
        id,
        url: result.url,
      });

      return { job: job.id, url: result.url };
    } finally {
      // Both keys expire anyway; a failed removal must not redo a PDF that is already saved.
      await this.broker.cacher
        .del([screenshotsKey, placesKey, informationalKey, informationalRowsKey])
        .catch((error: unknown) => this.logger.warn('PDF snapshot not removed', error));
    }
  }

  @Action({
    queue: true,
    params: {
      id: 'number',
    },
    timeout: 0,
  })
  async generateAndSaveGeojson(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    const { job } = ctx.locals;

    const request: Request = await ctx.call('requests.resolve', {
      id,
      populate: 'createdBy,tenant',
      throwIfNotExist: true,
    });

    const requestData = await getRequestData(ctx, id, {
      loadPlaces: false,
      loadLegend: false,
      loadInformationalForms: false,
    });

    function getPlacesFeatures(places: any[]) {
      const result: any[] = [];
      places?.forEach((place) => {
        place.forms?.forEach((form: any) => {
          const { features } = form.geom || [];
          const featuresToInsert = features.map((f: any) => {
            f.properties = getObservationFormProperties(
              form,
              { speciesById: requestData.speciesById, speciesId: place.species },
              { id: `${place.id}`, placeCode: place.placeCode },
            );
            return f;
          });

          result.push(...featuresToInsert);
        });
      });

      return result;
    }

    function getInformationalFormsFeatures(informationalForms: { [key: string]: any }) {
      const result: any[] = [];

      Object.values(informationalForms)?.forEach((item) => {
        item?.forms?.forEach((form: any) => {
          const { features } = form.geom || [];
          const featuresToInsert = features.map((f: any) => {
            f.properties = getObservationFormProperties(form, {
              speciesById: requestData.speciesById,
              speciesId: form.species,
            });
            return f;
          });

          result.push(...featuresToInsert);
        });
      });
      return result;
    }

    async function* fetchGeoJSONChunks(batchSize: number = 100) {
      let offset = 0;
      let isFirstChunk = true;
      const stats = {
        noPlaces: false,
        noInformationForms: false,
      };

      yield `{"type":"FeatureCollection","crs":${JSON.stringify(LKS_94_CRS)},"features":[`;

      while (true) {
        const places = stats.noPlaces
          ? []
          : await getPlaces(ctx, id, {
              date: requestData.requestDate,
              translatesAndFormTypes: requestData.translates,
              limit: batchSize,
              offset,
            });

        const informationalForms = stats.noInformationForms
          ? {}
          : await getInformationalForms(ctx, id, {
              date: requestData.requestDate,
              translatesAndFormTypes: requestData.translates,
              limit: batchSize,
              offset,
            });

        const placesFeatures = getPlacesFeatures(places);
        const informationalFormsFeatures = getInformationalFormsFeatures(informationalForms);
        stats.noInformationForms = !informationalFormsFeatures.length;
        stats.noPlaces = !placesFeatures.length;

        if (stats.noInformationForms && stats.noPlaces) break; // Stop when no more data

        // Yield features as JSON (prepend a comma if it's not the first chunk)
        yield (isFirstChunk ? '' : ',') +
          JSON.stringify([...placesFeatures, ...informationalFormsFeatures]).slice(1, -1);

        isFirstChunk = false;
        offset += batchSize;
      }

      yield `]}`; // Close GeoJSON structure
    }

    const folder = getRequestFolderName(
      request.createdBy as unknown as User,
      request.tenant as Tenant,
    );

    const stream = Readable.from(fetchGeoJSONChunks(100));
    const pass = new PassThrough();
    stream.pipe(pass);

    const result: any = await ctx.call(
      'minio.uploadFile',
      {
        payload: pass,
        folder,
        isPrivate: true,
        types: FILE_TYPES,
      },
      {
        meta: {
          mimetype: 'application/geo+json',
          filename: `israsas-${request.id}.geojson`,
        },
      },
    );

    await ctx.call('requests.saveGeneratedGeojson', {
      id,
      url: result.url,
    });

    return { job: job?.id, url: result?.url };
  }

  @Action({
    params: {
      id: 'number',
    },
    timeout: 0,
    visibility: 'protected',
  })
  async initiatePdfGenerate(ctx: Context<{ id: number }>) {
    const data: any[] = [];

    const { id } = ctx.params;
    const requestData = await getRequestData(ctx, id, { loadPlaces: false, loadLegend: false });
    const places = await getPlaceScreenshotRefs(ctx, id, requestData.requestDate);

    const params = await getMapsSearchParams(ctx);

    // add preview screenshot
    params.set('request', requestData?.id?.toString());

    data.push({
      url: mapsUrl(params),
      hash: requestData.previewScreenshotHash,
    });
    params.delete('request');

    const placesUrl = mapsUrl(params);

    // add all informational forms by species
    Object.values(requestData?.informationalForms).forEach((item) => {
      data.push({
        url: informationalFormsUrl(params, item.forms),
        hash: item.hash,
      });
    });

    const childrenJobs = [
      ...data.map((item) => ({
        params: { ...item, waitFor: '#image-canvas-0' },
        name: 'jobs',
        action: 'saveScreenshot',
        options: SCREENSHOT_JOB_OPTIONS,
      })),
      ..._.chunk(places, PLACE_SCREENSHOT_CHUNK).map((chunk) => ({
        params: { url: placesUrl, places: chunk },
        name: 'jobs',
        action: 'saveScreenshots',
        options: SCREENSHOT_JOB_OPTIONS,
      })),
    ];

    return this.flow(ctx, 'jobs.requests', 'generateAndSavePdf', { id }, childrenJobs);
  }

  @Action({
    params: {
      id: 'number',
    },
    timeout: 0,
    visibility: 'protected',
  })
  async initiateShpGenerate(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    return ctx.call('shp.requests.initiateShpGenerate', { id });
  }

  @Action({
    params: {
      id: 'number',
    },
    timeout: 0,
    visibility: 'protected',
  })
  async initiateGdbGenerate(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    return ctx.call('gdb.requests.initiateGdbGenerate', { id });
  }

  @Action({
    params: {
      id: 'number',
    },
    timeout: 0,
    visibility: 'protected',
  })
  async initiateGpkgGenerate(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    return ctx.call('gpkg.requests.initiateGpkgGenerate', { id });
  }

  @Action({
    params: {
      id: 'number',
    },
    timeout: 0,
    visibility: 'protected',
  })
  async initiateGeojsonGenerate(ctx: Context<{ id: number }>) {
    const { id } = ctx.params;
    return this.queue(ctx, 'jobs.requests', 'generateAndSaveGeojson', { id });
  }

  @Action({
    params: {
      id: {
        type: 'number',
        convert: true,
      },
      secret: 'string',
      skey: 'string',
      part: { type: 'enum', values: REQUEST_PDF_PARTS, optional: true },
      offset: { type: 'number', convert: true, integer: true, min: 0, optional: true },
    },
    rest: 'GET /:id/html',
    auth: AuthType.PUBLIC,
    timeout: 0,
  })
  async getRequestHtml(
    ctx: Context<
      { id: number; secret: string; skey: string; part?: RequestPdfPart; offset?: number },
      { $responseType: string; $responseHeaders: any }
    >,
  ) {
    ctx.meta.$responseType = 'text/html';

    const { id, secret, skey: screenshotsRedisKey, part, offset } = ctx.params;

    const request: Request = await ctx.call('requests.resolve', { id });

    const secretToApprove = getRequestSecret(request);
    if (!request?.id || !secret || secret !== secretToApprove) {
      return throwNotFoundError('Invalid secret!');
    }

    let screenshotsByHash: any = {};
    let placeIds: number[] | undefined;
    let informationalChunks: number[][] | undefined;
    let informationalRows: InformationalListRow[] | undefined;

    if (screenshotsRedisKey !== 'admin_preview') {
      screenshotsByHash = await this.broker.cacher.get(`screenshots.${screenshotsRedisKey}`);
      const cachedPlaceIds: unknown = await this.broker.cacher.get(
        `pdf.places.${screenshotsRedisKey}`,
      );
      // The row list runs to megabytes; only the parts that print from a key read it.
      const cachedChunks: unknown =
        part === 'informational' &&
        (await this.broker.cacher.get(`pdf.informational.${screenshotsRedisKey}`));
      const cachedRows: unknown =
        part === 'summary' &&
        (await this.broker.cacher.get(`pdf.informationalRows.${screenshotsRedisKey}`));
      placeIds = Array.isArray(cachedPlaceIds) ? cachedPlaceIds : undefined;
      informationalChunks = Array.isArray(cachedChunks) ? cachedChunks : undefined;
      informationalRows = Array.isArray(cachedRows) ? cachedRows : undefined;
      const partSnapshotMissing =
        (part === 'informational' && !informationalChunks) ||
        (part === 'summary' && !informationalRows);
      if (!screenshotsByHash || !placeIds || partSnapshotMissing) {
        return throwNotFoundError('This PDF snapshot has expired');
      }
    }

    const requestData = await getRequestPdfData(
      ctx,
      id,
      part,
      offset,
      placeIds,
      informationalChunks,
      informationalRows,
    );

    const isPrint = screenshotsRedisKey !== 'admin_preview';
    const screenshotOf = (key: string) => {
      if (isPrint && !screenshotsByHash[key]) {
        throw new Error(`The PDF snapshot has no map ${key}`);
      }
      return screenshotsByHash[key] || '';
    };

    // set screenshots for places
    if (requestData.sections.places) {
      requestData.places.forEach((p: { id: number; screenshot: string }) => {
        p.screenshot = screenshotOf(placeScreenshotKey(p.id));
      });
    }

    // set screenshots for informational forms
    if (requestData.sections.informational && !requestData.isInvasive) {
      Object.entries(requestData.informationalForms || {}).forEach(([key, value]) => {
        requestData.informationalForms[key].screenshot = screenshotOf(value.hash);
      });
    }

    requestData.previewScreenshot = screenshotsByHash[requestData.previewScreenshotHash] || '';

    return getTemplateHtml('request-pdf.ejs', requestData);
  }

  @Method
  async printPdfInParts(
    ctx: Context,
    id: number,
    parts: Array<{ part: RequestPdfPart; offset: number }>,
    htmlUrl: (query: string) => string,
    footerHtml: (numbers: 'none' | 'only') => string,
  ): Promise<NodeJS.ReadableStream> {
    const uploaded: FileUploadResponse[] = [];
    const removeParts = async () => {
      for (const { path } of uploaded) {
        await ctx.call('minio.removeFile', { path });
      }
    };
    const printPart = async ({ part, offset }: { part: RequestPdfPart; offset: number }) => {
      const pdf: NodeJS.ReadableStream = await ctx.call('tools.makePdf', {
        url: htmlUrl(`&part=${part}&offset=${offset}`),
        footer: footerHtml('none'),
      });
      // No `name`: a random object name keeps a part of the extract unguessable.
      const object: FileUploadResponse = await ctx.call(
        'minio.uploadFile',
        {
          payload: pdf,
          folder: PDF_PART_FOLDER,
          isPrivate: true,
          types: FILE_TYPES,
          presign: true,
        },
        {
          meta: { mimetype: 'application/pdf', filename: `israsas-${id}-${part}.pdf` },
          timeout: 0,
        },
      );
      uploaded.push(object);
      return object;
    };

    try {
      // Single observations are read live, so they print first, beside the snapshot taken moments ago.
      const printOrder = _.sortBy(parts, ({ part }) => (part === 'informational' ? 0 : 1));
      const urls = new Map<typeof parts[number], string>();
      for (const batch of _.chunk(printOrder, PDF_PARTS_AT_ONCE)) {
        // Settled, so a part still printing beside a failed one is uploaded before the cleanup runs.
        const printed = await Promise.allSettled(batch.map(printPart));
        for (const [index, result] of printed.entries()) {
          if (result.status === 'rejected') throw result.reason;
          urls.set(batch[index], result.value.presignedUrl);
        }
      }

      const merged: NodeJS.ReadableStream = await ctx.call('tools.mergePdfs', {
        parts: parts.map((part) => urls.get(part)),
        footer: footerHtml('only'),
      });
      // tools fetches each part again while it streams the joined PDF, so they stay until it is read.
      finished(merged, () =>
        removeParts().catch((error: unknown) => this.logger.warn('PDF parts not removed', error)),
      );
      return merged;
    } catch (err) {
      await removeParts();
      throw err;
    }
  }
}
