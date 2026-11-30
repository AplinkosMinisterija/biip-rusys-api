import { createServer, ServerResponse, Server } from 'http';
import { ServiceBroker } from 'moleculer';
import { AddressInfo } from 'net';
import ToolsService from './tools.service';

const readAll = async (stream: NodeJS.ReadableStream) => {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.from(chunk as Buffer));
  }
  return Buffer.concat(chunks);
};

describe('tools service', () => {
  const originalToolsHost = process.env.TOOLS_HOST;
  const pdfBytes = Buffer.from('%PDF-1.7 synthetic \x00\x01\xff bytes');

  let server: Server;
  let broker: ServiceBroker;
  let received: { body: string; path?: string; method?: string };
  let respond: (res: ServerResponse) => void;
  const sentBodies: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    server = createServer((req, res) => {
      received.method = req.method;
      received.path = req.url;
      let body = '';
      req.on('data', (chunk) => {
        body += chunk;
        received.body += chunk;
      });
      req.on('end', () => {
        sentBodies.push(body ? JSON.parse(body) : {});
        respond(res);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    process.env.TOOLS_HOST = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    broker = new ServiceBroker({ logger: false });
    broker.createService(ToolsService);
    await broker.start();
  });

  afterAll(async () => {
    await broker.stop();
    await new Promise((resolve) => server.close(resolve));
    if (originalToolsHost === undefined) {
      delete process.env.TOOLS_HOST;
    } else {
      process.env.TOOLS_HOST = originalToolsHost;
    }
  });

  beforeEach(() => {
    received = { body: '' };
    respond = (res) => res.end(pdfBytes);
  });

  // The actions are protected, so they are called the way a sibling service does.
  const call = (action: string, params: unknown) =>
    broker.call(action, params, { timeout: 0 }) as Promise<NodeJS.ReadableStream>;

  describe('makeScreenshot', () => {
    it('posts the map url in the body, so a map of thousands of forms fits', async () => {
      const ids = Array.from({ length: 3000 }, (_, index) => 100000 + index);
      const url = `http://maps.test/rusys?informationalForm=${encodeURIComponent(
        JSON.stringify({ $in: ids }),
      )}`;

      const image = await call('tools.makeScreenshot', { url, waitFor: '#image-canvas-0' });

      expect({ method: received.method, path: received.path }).toEqual({
        method: 'POST',
        path: '/screenshot',
      });
      expect(JSON.parse(received.body)).toMatchObject({ url, waitFor: '#image-canvas-0' });
      expect((await readAll(image)).equals(pdfBytes)).toBe(true);
    });

    it('rejects a refused browserless session so the job retries', async () => {
      respond = (res) => {
        res.statusCode = 429;
        res.end('busy');
      };

      await expect(
        call('tools.makeScreenshot', { url: 'http://example.test/map' }),
      ).rejects.toThrow('429');
    });
  });

  describe('makeScreenshots', () => {
    const batch = {
      url: 'http://maps.test/rusys?screenshot=1&batch=1&place=1',
      items: [{ place: 1 }, { place: 2 }],
    };

    it('posts the batch to /screenshot/batch and returns the images', async () => {
      respond = (res) => res.end(JSON.stringify({ images: ['a', 'b'] }));

      await expect(call('tools.makeScreenshots', batch)).resolves.toEqual({ images: ['a', 'b'] });
      expect({
        method: received.method,
        path: received.path,
        body: JSON.parse(received.body),
      }).toEqual({ method: 'POST', path: '/screenshot/batch', body: batch });
    });

    it('rejects with the status of a failing batch', async () => {
      respond = (res) => {
        res.statusCode = 502;
        res.end('Screenshot batch failed with 400');
      };

      await expect(call('tools.makeScreenshots', batch)).rejects.toThrow('502');
    });
  });

  describe('mergePdfs', () => {
    const joined = Buffer.from('%PDF-1.7 joined\nstartxref\n9\n%%EOF\n');
    const callMerge = () =>
      call('tools.mergePdfs', { parts: ['http://minio.test/a'], footer: '<b>n</b>' });

    it('hands back a joined PDF that reaches its %%EOF', async () => {
      respond = (res) => res.end(joined);

      expect((await readAll(await callMerge())).equals(joined)).toBe(true);
    });

    it('fails a joined PDF that stops before its %%EOF, so no short extract is saved', async () => {
      respond = (res) => res.end('%PDF-1.7 the first parts only');

      await expect(readAll(await callMerge())).rejects.toThrow('%%EOF');
    });

    it('fails when tools breaks off the answer', async () => {
      respond = (res) => {
        res.write('%PDF-1.7 the first parts only');
        setTimeout(() => res.destroy(), 20);
      };

      await expect(readAll(await callMerge())).rejects.toThrow();
    });

    it('posts the parts to /pdf/merge with the layout makePdf prints with', async () => {
      respond = (res) => res.end(joined);
      await readAll(await callMerge());
      await readAll(await call('tools.makePdf', { url: 'http://example.test/page' }));

      const [merge, single] = sentBodies.splice(-2);
      expect(received.path).toBe('/pdf');
      expect(merge).toMatchObject({ parts: ['http://minio.test/a'], footer: '<b>n</b>' });
      expect({ height: merge.height, width: merge.width, margin: merge.margin }).toEqual({
        height: single.height,
        width: single.width,
        margin: single.margin,
      });
    });
  });

  describe('makePdf', () => {
    it('posts the page to /pdf and hands back the pdf bytes as a node stream', async () => {
      const pdf = await call('tools.makePdf', {
        url: 'http://example.test/page',
        footer: '<b>1</b>',
      });

      expect(received.method).toBe('POST');
      expect(received.path).toBe('/pdf');
      expect(JSON.parse(received.body)).toEqual({
        url: 'http://example.test/page',
        footer: '<b>1</b>',
        height: 877,
        width: 620,
        margin: { top: 50, bottom: 50, left: 50, right: 50 },
      });
      expect(typeof pdf.pipe).toBe('function');
      expect((await readAll(pdf)).equals(pdfBytes)).toBe(true);
    });

    it('waits for a slow answer instead of giving up', async () => {
      respond = (res) => setTimeout(() => res.end(pdfBytes), 300);

      const pdf = await call('tools.makePdf', { url: 'http://example.test/large' });

      expect((await readAll(pdf)).equals(pdfBytes)).toBe(true);
    });

    it('rejects with an Error carrying the status and body of a failing answer', async () => {
      respond = (res) => {
        res.writeHead(500);
        res.end('chromium crashed');
      };

      const error = await call('tools.makePdf', { url: 'http://example.test/page' }).catch(
        (e) => e,
      );

      expect(error).toBeInstanceOf(Error);
      expect(error.message).toContain('/pdf');
      expect(error.message).toContain('500');
      expect(error.message).toContain('chromium crashed');
    });
  });

  describe('vector exports', () => {
    it('still reject with the status and body of a failing answer', async () => {
      respond = (res) => {
        res.writeHead(413);
        res.end('source too large');
      };

      const error = await call('tools.makeShp', { layers: [], name: 'test', srid: 3346 }).catch(
        (e) => e,
      );

      expect(received.path).toBe('/shp');
      expect(error).toBeInstanceOf(Error);
      expect(error.message).toBe('tools /shp returned 413: source too large');
    });
  });
});
