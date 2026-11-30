'use strict';

import Moleculer, { Context } from 'moleculer';
import { Action, Method, Service } from 'moleculer-decorators';
// @ts-ignore
import MinioMixin from 'moleculer-minio';
import moment from 'moment';
import {
  getExtention,
  getMimetype,
  getPublicFileName,
  IMAGE_TYPES,
  MultipartMeta,
  throwFileTooLargeError,
  throwNotFoundError,
  throwUnableToUploadError,
  throwUnsupportedMimetypeError,
} from '../types';
import { AuthType, UserAuthMeta } from './api.service';

// minio's own typings do not compile under this TypeScript.
const { Client: MinioClient } = require('minio') as {
  Client: new (options: Record<string, unknown>) => unknown;
};

export const BUCKET_NAME = () => process.env.MINIO_BUCKET || 'rusys';

// `url` follows the isPrivate flag; presignedUrl is set only when presign was asked for.
export interface FileUploadResponse {
  success: boolean;
  url: string;
  size: number;
  filename: string;
  path: string;
  privateUrl: string;
  publicUrl: string;
  presignedUrl?: string;
  mimetype?: string;
}

@Service({
  name: 'minio',
  mixins: [MinioMixin],
  settings: {
    endPoint: process.env.MINIO_ENDPOINT,
    port: parseInt(process.env.MINIO_PORT),
    useSSL: process.env.MINIO_USESSL === 'true',
    accessKey: process.env.MINIO_ACCESSKEY,
    secretKey: process.env.MINIO_SECRETKEY,
  },
})
export default class MinioService extends Moleculer.Service {
  // Given no size, minio-js sizes parts for a 5 TiB object and buffers ~560 MB of the stream per part.
  @Method
  createMinioClient() {
    return new MinioClient({
      endPoint: this.settings.endPoint,
      port: this.settings.port,
      useSSL: this.settings.useSSL,
      accessKey: this.settings.accessKey,
      secretKey: this.settings.secretKey,
      partSize: 64 * 1024 * 1024,
    });
  }

  @Action({
    params: {
      bucketName: {
        type: 'string',
        optional: true,
        default: BUCKET_NAME(),
      },
      objectName: 'string',
      isPrivate: {
        type: 'boolean',
        default: false,
      },
    },
  })
  getUrl(
    ctx: Context<{
      bucketName: string;
      objectName: string;
      isPrivate?: boolean;
    }>,
  ) {
    const { bucketName, objectName, isPrivate } = ctx.params;

    return this.getObjectUrl(objectName, isPrivate, bucketName);
  }

  @Action({
    params: {
      folder: 'string',
      types: {
        type: 'array',
        items: 'string',
        optional: true,
        default: IMAGE_TYPES,
      },
      name: {
        type: 'string',
        optional: true,
      },
      isPrivate: {
        type: 'boolean',
        default: false,
      },
      presign: {
        type: 'boolean',
        default: false,
      },
      maxSize: {
        type: 'number',
        optional: true,
      },
    },
    timeout: 0,
  })
  async uploadFile(
    ctx: Context<
      {
        payload: NodeJS.ReadableStream;
        folder: string;
        types: string[];
        name: string;
        presign?: boolean;
        isPrivate?: boolean;
        maxSize?: number;
      },
      UserAuthMeta & MultipartMeta & { protected?: boolean }
    >,
  ) {
    const { mimetype, filename } = ctx.meta;
    const { folder, payload, types, isPrivate, name: defaultName, presign, maxSize } = ctx.params;
    const name = defaultName || getPublicFileName(50);

    if (!types.includes(mimetype)) {
      throwUnsupportedMimetypeError();
    }

    const extension = getExtention(mimetype);

    const objectFileName = `${folder}/${name}.${extension}`;
    const bucketName = BUCKET_NAME();

    try {
      await ctx.call('minio.putObject', payload, {
        meta: {
          bucketName,
          objectName: objectFileName,
          metaData: {
            'Content-Type': mimetype,
          },
        },
        timeout: 0,
      });
    } catch (_e) {
      throwUnableToUploadError();
    }

    const { size }: { size: number } = await ctx.call(
      'minio.statObject',
      {
        objectName: objectFileName,
        bucketName,
      },
      { timeout: 0 },
    );

    if (maxSize && size > maxSize) {
      await ctx.call('minio.removeObject', { bucketName, objectName: objectFileName });
      throwFileTooLargeError();
    }

    const url: string = await ctx.call('minio.getUrl', {
      objectName: objectFileName,
      isPrivate,
      bucketName,
    });

    const response: FileUploadResponse = {
      success: true,
      url,
      size,
      filename,
      path: `${bucketName}/${objectFileName}`,
      mimetype,
      privateUrl: this.getObjectUrl(objectFileName, true, bucketName),
      publicUrl: this.getObjectUrl(objectFileName, false, bucketName),
    };

    if (presign) {
      response.presignedUrl = await this.getPresignedUrl(ctx, objectFileName, bucketName);
    }

    return response;
  }

  @Action({
    params: {
      name: {
        type: 'array',
        items: {
          type: 'string',
          convert: true,
        },
      },
      download: 'string|convert|optional',
    },
    auth: AuthType.PUBLIC,
    rest: 'GET /:bucket/:name+',
  })
  async getFile(
    ctx: Context<
      { bucket: string; name: string[]; download?: string },
      {
        $responseHeaders: any;
        $statusCode: number;
        $statusMessage: string;
        $responseType: string;
      }
    >,
  ) {
    const { bucket, name } = ctx.params;

    try {
      const reader: NodeJS.ReadableStream = await ctx.call('minio.getObject', {
        bucketName: bucket,
        objectName: name.join('/'),
      });

      const filename = name[name.length - 1];
      const mimetype = getMimetype(filename);
      if (mimetype) {
        ctx.meta.$responseType = mimetype;
      }

      if (ctx.params.download) {
        ctx.meta.$responseHeaders = {
          'Content-Disposition': `attachment; filename="${ctx.params.download}"`,
        };
      }

      return reader;
    } catch (err) {
      return throwNotFoundError('File not found.');
    }
  }

  @Action({
    params: {
      objectName: 'string',
      bucketName: {
        type: 'string',
        default: BUCKET_NAME(),
      },
    },
  })
  async fileStat(ctx: Context<{ bucketName: string; objectName: string }>) {
    const { bucketName, objectName } = ctx.params;

    const response: any = {
      exists: false,
    };
    try {
      const data: any = await ctx.call('minio.statObject', {
        bucketName,
        objectName,
      });

      response.exists = data?.size > 100;

      if (response.exists) {
        const presignedUrl: string = await this.getPresignedUrl(ctx, objectName, bucketName);

        response.publicUrl = this.getObjectUrl(objectName, false, bucketName);
        response.privateUrl = this.getObjectUrl(objectName, true, bucketName);
        response.presignedUrl = presignedUrl;
        response.lastModified = moment(data.lastModified).format();
      }

      return response;
    } catch (err) {}

    return response;
  }

  @Action()
  async cleanTempFolder(ctx: Context) {
    const objects: any[] = await ctx.call('minio.listObjectsV2', {
      bucketName: BUCKET_NAME(),
      prefix: 'temp',
      recursive: true,
    });

    return ctx.call('minio.removeObjects', {
      bucketName: BUCKET_NAME(),
      objectNames: objects.map((item) => item.name),
    });
  }

  @Action({
    params: {
      path: 'string',
    },
  })
  async removeFile(ctx: Context<{ path: string }>) {
    const { path } = ctx.params;

    const [bucket, ...paths] = path.split('/');

    try {
      const result = await ctx.call('minio.removeObject', {
        bucketName: bucket,
        objectName: paths.join('/'),
      });
      return { sucess: !result };
    } catch (err) {
      return { succes: false };
    }
  }

  async started() {
    try {
      const bucketExists: boolean = await this.actions.bucketExists({
        bucketName: BUCKET_NAME(),
      });

      if (!bucketExists) {
        await this.actions.makeBucket({
          bucketName: BUCKET_NAME(),
        });

        await this.client.setBucketPolicy(
          BUCKET_NAME(),
          JSON.stringify({
            Version: '2012-10-17',
            Statement: [
              {
                Effect: 'Allow',
                Principal: {
                  AWS: ['*'],
                },
                Action: ['s3:GetObject'],
                Resource: [
                  `arn:aws:s3:::${BUCKET_NAME()}/uploads/species/*`,
                  `arn:aws:s3:::${BUCKET_NAME()}/uploads/forms/*`,
                ],
              },
            ],
          }),
        );

        await this.client.setBucketLifecycle(BUCKET_NAME(), {
          Rule: [
            {
              ID: 'Expiration Rule For Temp Files',
              Status: 'Enabled',
              Filter: {
                Prefix: 'temp/*',
              },
              Expiration: {
                Days: '7',
              },
            },
          ],
        });
      }
    } catch (err) {
      this.broker.logger.fatal(err);
    }
  }

  @Method
  getObjectUrl(objectName: string, isPrivate: boolean = false, bucketName: string = BUCKET_NAME()) {
    const hasSSL = process.env.MINIO_USESSL === 'true';
    let hostUrl = `http${hasSSL ? 's' : ''}://${process.env.MINIO_ENDPOINT}`;

    if (isPrivate) {
      hostUrl = `${process.env.SERVER_HOST}/minio`;
    }

    return `${hostUrl}/${bucketName}/${objectName}`;
  }

  @Method
  getPresignedUrl(
    ctx: Context,
    objectName: string,
    bucketName: string = BUCKET_NAME(),
  ): Promise<string> {
    return ctx.call('minio.presignedUrl', {
      bucketName,
      objectName,
      httpMethod: 'GET',
      expires: 60 * 60 * 24 * 7, // 1 week
      reqParams: {},
      requestDate: moment().format(),
    });
  }

  created() {
    if (!process.env.MINIO_ACCESSKEY || !process.env.MINIO_SECRETKEY) {
      this.broker.fatal('MINIO is not configured');
    }
  }
}
