# Request PDF Batch Screenshots Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Photograph a request's places several times faster by rendering many places in one loaded
maps-web page (B), and skip places whose map has not changed since an earlier PDF (C). Every image
stays pixel-identical to today's.

**Architecture:** maps-web gets a screenshot-batch mode. It loads once, and then
`window.__screenshotBatch.show(item)` switches the place filter and zooms, with no reload. biip-tools
gets `POST /tools/screenshot/batch`. It drives that page through browserless `/function` and
returns one JPEG per item. rusys-api photographs places in chunks of 25 through that endpoint. It
keys each place image on the place's current geometry, so an unchanged place is reused from MinIO
instead of photographed again. The overview and informational-group screenshots keep today's
single-page path.

**Tech Stack:** Vue 3 + OpenLayers (biip-maps-web), Moleculer (biip-tools, biip-rusys-api), BullMQ
flows, browserless/chrome v1 `/function` (puppeteer), MinIO.

**Spec:** the user's choices of 2026-11-27 ("B + C", every place keeps its map, images unchanged)
and the spike measured the same day. The spike diff is in the session scratchpad as
`spike-mapsweb.diff`.

## Global Constraints

- Screenshots and legends stay exactly as today. Every task that changes rendering passes a
  pixel-identity gate against today's single-page screenshot of the same place.
- biip-tools is shared, so `/tools/screenshot` keeps working unchanged.
- Deploy order in every environment: maps-web → biip-tools → rusys-api. Until all three are in
  place, rusys-api uses the old path.
- A page that is not a secure context (plain `http://` on a non-localhost host) never finishes
  loading maps-web. Local tests reach maps-web through `localhost`, with browserless on the host
  network.
- Yarn only; Node 18 images; no comments except one-line WHYs.

**Spike (2026-11-27, prod data, same local build, browserless with prod settings):**

| path | per place | pixels vs today |
|---|---|---|
| today: one page load per place | 4.71 s average | – |
| batch: first place | 4.74 s | identical |
| batch: following places | 1.00–1.48 s, 1.21 s average | 0 differing, 10/10 |

The per-place time creeps up within one page, so a chunk is capped at 25 places.

## Review Focus

1. A place whose map shows a layer that loads after the zoom: its batch image must still equal the
   single-page image. Test: Task 1 gate, over 10 INVA places and 5 SRIS places on staging.
2. A batch in which one place fails (QGIS error, timeout): nothing from that chunk is written, and
   the chunk is retried as a whole. Test: Task 4, a failing tools call rejects the chunk job and
   uploads nothing.
3. A place moved or redrawn since its last screenshot: it must be photographed again, not served
   from the cache. Test: Task 3, the hash changes when the geometry hash changes.
4. A PDF whose places are all already cached: no tools call at all. Test: Task 4.
5. An older maps-web without batch mode (wrong deploy order): the batch fails within one chunk
   timeout and the PDF fails loudly. It never mixes images. Test: Task 2, a page that never sets
   `data-batch-ready` rejects within `readyTimeout`.

---

### Task 1: maps-web screenshot-batch mode

**Files:**
- Modify: `biip-maps-web/src/routes/rusys.vue` (after the `if (query.place || query.informationalForm)` zoom)
- Modify: `biip-maps-web/src/App.vue` (the `isLoaded` screenshot watch)

**Interfaces:**
- Produces: on `?screenshot=1&batch=1`, `document.body.dataset.batchReady = 'true'` once the first
  view is drawn, and the canvases stay canvases. It also exposes
  `window.__screenshotBatch.show(item: { place: number }): Promise<void>`, which applies
  `filterById('id', item.place)`, calls `updateLayerQuery` on `rusysService` and `rusysGridService`,
  and then awaits `mapLayers.zoom(rusysService.id)`.

- [ ] **Step 1:** Port the spike, renaming `place(id)` to `show({ place })`.
- [ ] **Step 2:** Run `yarn build`. Expected: exit 0.
- [ ] **Step 3: Pixel gate.** Serve with `vite preview --host 0.0.0.0` and run browserless on the
  host network against `http://localhost:4173`. For 10 INVA places, take a single-page screenshot
  (no `batch`) and a batch screenshot, in PNG. Expected: 0 differing pixels for every place.
- [ ] **Step 4: Commit** `feat: screenshot many places in one loaded page`.

### Task 2: biip-tools `POST /tools/screenshot/batch`

**Files:**
- Modify: `biip-tools/services/screenshot.service.ts` (new action `batch`)
- Test: `biip-tools/services/screenshot.service.spec.ts`

**Interfaces:**
- Produces: `screenshot.batch`, REST `POST /screenshot/batch`. Params:
  `{ url: string (url), items: object[] (min 1, max 50), width = 1280, height = 720, quality = 75, readyTimeout = 120000 }`.
  It returns `{ images: string[] }`, base64 JPEGs in `items` order. It loads `url` (whose query
  already selects `items[0]`) with `networkidle0`, waits for `body[data-batch-ready="true"]`, and
  shoots. For each following item it calls `window.__screenshotBatch.show(item)`, then
  `page.waitForNetworkIdle({ idleTime: 500 })`, and shoots. It runs through browserless
  `POST ${CHROME_API_ENDPOINT}/function` with `{ code, context }`.

- [ ] **Step 1: Failing tests** (fetch mocked):
  - `it('runs the items through one browserless function')`: one fetch to `/function`; `context` equals `{ url, items, width: 1280, height: 720, quality: 75, readyTimeout: 120000 }`.
  - `it('returns the images in item order')`: browserless answers `{ images: ['a', 'b'] }`, and the action resolves to the same.
  - `it('rejects when browserless fails')`: a 400 with body `Waiting for selector ... exceeded` rejects with a message containing `400`.
  - `it('rejects an empty item list')`: `items: []` gives `ValidationError`.
- [ ] **Step 2: Run** `yarn jest services/screenshot.service.spec.ts`. Expected: the new tests FAIL.
- [ ] **Step 3: Implement.** Keep the puppeteer function as a constant string in the service.
- [ ] **Step 4: Run** `yarn jest && yarn lint && yarn build`. Expected: green.
- [ ] **Step 5: Commit** `feat: screenshot several views of one page in a single browser session`.

### Task 3: rusys-api keys a place screenshot on the place's current geometry

**Files:**
- Modify: `utils/db.queries.ts` › `getPlacesByRequestIds` (select `md5(ST_AsBinary(places.geom)) as geom_hash`)
- Modify: `services/requests.service.ts` › `getPlacesByRequest` (pass `geomHash` through)
- Modify: `utils/pdf/requests.ts` › `getPlaces` (hash from `placeScreenshotHash`)
- Create: `utils/screenshots.ts` with `placeScreenshotHash(placeId: number, geomHash: string): string`,
  `SCREENSHOT_FOLDER = 'screenshots'` and `SCREENSHOT_MAX_AGE_DAYS = 30`. The module imports nothing
  from services.
- Modify: `services/jobs.service.ts` (folder and age from `utils/screenshots.ts`)
- Modify: `services/minio.service.ts` (add a lifecycle rule for prefix `screenshots/`, expiring after 30 days)
- Test: `utils/screenshots.spec.ts`

- [ ] **Step 1: Failing tests:**
  - `it('changes when the place geometry changes')`: `placeScreenshotHash(1, 'a') !== placeScreenshotHash(1, 'b')`.
  - `it('is stable for an unchanged place')`: two calls with the same arguments are equal.
  - `it('differs between places with the same geometry')`: `placeScreenshotHash(1, 'a') !== placeScreenshotHash(2, 'a')`.
- [ ] **Step 2: Run** `npx jest utils/screenshots.spec.ts`. Expected: FAIL (module missing).
- [ ] **Step 3: Implement.** `toMD5Hash(`place=${placeId}&geom=${geomHash}`)`, then wire it in.
- [ ] **Step 4: Run** `npx jest --testPathIgnorePatterns=dist && npx tsc --noEmit && yarn lint`.
  Also run the changed `getPlacesByRequestIds` for request 248 against the prod-copy database.
  Expected: green, and the row count is unchanged.
- [ ] **Step 5: Commit** `perf: reuse a place screenshot until the place changes`.

### Task 4: rusys-api photographs places in chunks

**Files:**
- Modify: `services/tools.service.ts` (action `makeScreenshots`, `visibility: 'protected'`, posts JSON to `/screenshot/batch` with `postJson`)
- Modify: `services/jobs.service.ts` (queued action `saveScreenshots`)
- Modify: `services/jobs.requests.service.ts` › `initiatePdfGenerate` (place children in chunks of
  `PLACE_SCREENSHOT_CHUNK = 25`), and the `screenshotsByHash` reduce in `generateAndSavePdf` (it
  accepts a child value that is one `{ hash, url }` or an array of them)
- Test: `services/jobs.service.spec.ts`, `services/jobs.requests.service.spec.ts`, `services/tools.service.spec.ts`

**Interfaces:**
- Consumes: Task 2's endpoint, and Task 3's `SCREENSHOT_FOLDER`, `SCREENSHOT_MAX_AGE_DAYS` and place hash.
- Produces: `jobs.saveScreenshots({ url: string, places: { id: number; hash: string }[] })`, which
  returns `{ hash: string; url: string }[]`. `url` is the maps URL without `place`; the action adds
  `batch=1&place=<first uncached id>`.

- [ ] **Step 1: Failing tests:**
  - `it('photographs only the places that are not cached')`: with `minio.fileStat` saying place 1 exists, `tools.makeScreenshots` is called with `items: [{ place: 2 }]` and a url containing `batch=1&place=2`.
  - `it('asks tools nothing when every place is cached')`.
  - `it('rejects the chunk when tools fails, uploading nothing')`.
  - `it('sends the places in chunks of 25')`: with 60 places, `initiatePdfGenerate` yields 3 `saveScreenshots` children (25, 25, 10), each with the retry options from the previous plan, plus the overview and informational children unchanged.
  - `it('reads both single and chunked screenshot results')`: the screenshots-by-hash map built from `[{hash:'a',url:'1'}, [{hash:'b',url:'2'}]]` is `{a:'1', b:'2'}`.
- [ ] **Step 2: Run** the three spec files. Expected: FAIL.
- [ ] **Step 3: Implement.** Write each image with `minio.uploadFile` under `SCREENSHOT_FOLDER`, `name: hash`.
- [ ] **Step 4: Run** `npx jest --testPathIgnorePatterns=dist && npx tsc --noEmit && yarn lint`. Expected: green.
- [ ] **Step 5: Commit** `perf: photograph a request's places in batches`.

### Task 5: end to end

- [ ] **Step 1: Local.** Run rusys-api on the prod-copy database, local biip-tools, browserless on
  the host network, and the maps-web preview build. Generate the PDF of request 248 (2,217
  places). Expected: the PDF is saved; screenshot wall time is recorded; a second generation calls
  tools only for the overview and informational groups.
- [ ] **Step 2: Staging**, after the user merges and deploys in order. Generate a 150–250 place
  request and compare its wall time with today's. Spot-check 5 place images against single-page
  screenshots (0 differing pixels).
- [ ] **Step 3:** Update `docs/areas/requests.md` with the batch contract and the new cost per place.
