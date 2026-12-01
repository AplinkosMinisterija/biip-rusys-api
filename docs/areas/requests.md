# Area: requests (išrašai / extracts)

A `request` is a citizen's or an institution's application to receive protected-species
data. When it is approved the API generates one file per format the applicant ticked and
stores the URLs on the request row. Everything below was expensive to find out; the file
layout itself is in the codemap.

## Shape

| Piece | Where |
|---|---|
| CRUD + status flow + document generation entry points | `services/requests.service.ts` |
| the queued jobs that build PDF and GeoJSON | `services/jobs.requests.service.ts` |
| the queued jobs that build SHP / GDB / GPKG | `services/{shp,gdb,gpkg}.requests.service.ts` → `utils/vector-export/service.ts` |
| export features + the declared fields per layer | `utils/vector-export/requests.ts` |
| streaming those features to one file per layer | `utils/vector-export/layer-files.ts` |
| upload + handover + persist + history for one generated file | `utils/vector-export/generate.ts` |
| the HTTP calls into biip-tools | `services/tools.service.ts` |
| data the PDF and the vector exports share | `utils/requests.ts` |

`RequestDocumentType` (`services/requests.service.ts`) is the contract both portals
render from: adding a member makes a new checkbox appear in `biip-rusys-web` and
`biip-admin-web` with no frontend change, so the member and its column must ship first.

## Invariants

- **One format = one column, one save action, one initiate action, one history entry.**
  `GENERATED_DOCUMENTS` in `requests.service.ts` is the single map from document type to
  column; `generateDocumentsIfNeeded` walks it. A format added to the enum but missing
  from that map is silently never generated.
- **`requests.service.ts › SAVE_GENERATED_FILE_ACTION` is `visibility: 'protected'`,** and
  so is every `initiate*`/`generate*` action. Moleculer reaches every action by its action
  path regardless of REST aliases, and the gateway whitelists `**` — see
  `rest-null-is-not-access-control` in memory. Dropping `protected` hands any
  authenticated caller the ability to overwrite another request's file URL.
- **A vector export layer name is ASCII** (`Radavietes`, `Stebejimai`, suffixes
  `_taskai` / `_linijos` / `_plotai`). For a Shapefile the layer name becomes a filename
  inside the ZIP, and diacritics there are mojibake on Windows. One payload serves all
  three formats, so the restriction of the narrowest format applies to all of them.
- **One layer holds one geometry type.** Shapefile and OpenFileGDB both reject a mixed
  layer, so `layer-files.ts › append` routes each feature to a file per geometry type and
  `requests.ts › toMultiGeometry` promotes singles to their `Multi*` variant. All of a
  layer's files share one `fields` constant, so they cannot disagree. A layer that turned
  out to hold a single type gets the plain name back by a rename at the end — with
  streaming, the set of types is only known after the last page.
- **Shapefile field names are the short `shortName`,** never the long name: DBF caps a
  field name at 10 characters and supports no aliases. GPKG and GDB get the long name plus
  a Lithuanian `alternativeName`, written through an OGR VRT wrapper in biip-tools. A
  colliding or over-long `shortName` makes GDAL rename the field to `FIELD_1` without
  failing, so `utils/vector-export/requests.spec.ts` pins uniqueness and length.
- **A layer reaches biip-tools as a presigned MinIO url, never inline.** The gateway caps
  a json body at 25MB — about 70k features — and 300k features is ~105MB, which also OOMs
  the 512M tools container while it is being built. `layer-files.ts` writes a file per
  layer (168MB peak RSS at 600k features), `generate.ts` uploads each as a private object
  under `<request folder>/tmp` with `presign: true` and no `name`, and removes them in a
  `finally`. biip-tools fetches a url only when its host is in
  `VECTOR_EXPORT_SOURCE_HOSTS` (set per environment in biip-infra to that environment's
  `MINIO_ENDPOINT`); unset means it fetches nothing.
- **Every tools call that can run for minutes goes through `utils/http.ts › postJson`.**
  Node's global fetch (undici) abandons a response after 300s of waiting for headers, and
  tools answers only when it is done: ogr2ogr for the vector formats (18–23s for 300k
  features), Chromium for the request PDF (minutes for a large area). `postJson` has no
  timeout, and `tools.service.ts › postToTools` turns a non-2xx answer into an `Error`
  with the status and body. `makePdf` and the vector actions return the `IncomingMessage`
  itself, so callers pass it on as a stream (never through `toReadableStream`, which
  expects a web stream reader). `makeScreenshot` is still on `fetch`; one place's
  screenshot is short.
- **Every action on `tools.service.ts` is `visibility: 'protected'`.** Each one takes a
  url and fetches it, so a published one is a fetcher pointed wherever an authenticated
  caller likes. moleculer-web refuses to publish any action whose visibility is set and
  not `published` (`moleculer-web/src/index.js:552`).
- **A GeoJSON's CRS belongs on the FeatureCollection, never on the geometries.** GDAL —
  and so QGIS — reads the legacy `crs` member off the top-level object only; one on each
  geometry is ignored and the layer opens as WGS84, dropping the LKS-94 metres somewhere
  off Africa. `utils/requests.ts › LKS_94_CRS` is the single definition, emitted once by
  the on-the-fly `requests.service.ts › getGeojson` and once in the opening chunk of the
  streamed `jobs.requests.service.ts › generateAndSaveGeojson`. `ogrinfo -al -so <file>`
  must print `PROJCRS["LKS94 / Lithuania TM"]`; a WKT naming EPSG:4326 means the member
  is in the wrong place.
- **A stored request geometry is a valid Polygon or MultiPolygon.** The postgis mixin writes
  `ST_Collect` of the drawn features: overlapping Polygons give an invalid MultiPolygon, and a
  Polygon mixed with a MultiPolygon gives a GeometryCollection that `ST_IsValid` passes even when
  its members overlap. Either one makes `st_intersects(requests.geom, places.geom)` throw
  `TopologyException: side location conflict`, so no format generates at all and the portal spins.
  The trigger `rusys_normalize_request_geom` (migration `20261127120000_normalizeRequestGeometries`)
  rewrites such a geometry on every insert/update. It is a trigger and not a field hook because a
  request can be auto-approved at insert, and generation starts from `requests.created`.
- **Vector export workers run `concurrency: 1`** (`utils/vector-export/service.ts`), not
  the repo's usual 5: each format has its own worker and ogr2ogr runs in a 512M tools
  container that also serves UETK.

## Traps

- **`this.broker.call` in a field hook drops the user** and a hidden species then throws
  `Taxonomy not found`; use `ctx.call`. See `ctx-call-vs-broker-call-hides-species`.
- **A pure util must not import a service.** `services/*.service.ts` import each other in
  a cycle, so a util that pulls one gets `undefined` for its exports under jest. Shared
  values live in `types/constants.ts` and the service re-exports them — that is why
  `TaxonomySpeciesType` is declared there and not in `taxonomies.species.service.ts`.
- **`utils/pdf/requests.ts` cannot be imported from a spec** (postmark → axios ESM kills
  the run). Logic that needs testing goes in a module whose imports are `import type`
  only — `utils/vector-export/requests.ts` is deliberately service-free for this reason.
  See `pdf-requests-util-cannot-be-imported-in-jest`.
- **`minio.uploadFile` must not be passed a `name`** for a generated file, or the object
  key stops matching what the download URL builds. The temp layer objects rely on the same
  default for a different reason: a random key is not derivable and two formats of one
  request cannot collide.
- **Migrations run before the broker starts,** so a backfill action can never precede
  them, and a migration must not read taxonomies (they are imported at runtime). A failed
  migration restart-loops the container; Compose calls it unhealthy after ~30s.
- **A format that fails generation leaves the portal spinning.** The frontend renders
  "download or spinner" with no third state, so a tools 500 shows an eternal
  "… išrašas kuriamas". The job does rethrow and reaches the logger, but nothing
  user-visible says "failed" — check the BullMQ failed queue, not the request row.
- **Plain `ST_MakeValid` turns the overlap of two parts into a hole,** silently dropping the places
  inside it. Dump the parts, make each valid, then union them.
- **`ST_Intersects` may throw only when one side is prepared** (one request against many places):
  a per-pair loop over the same geometries passes. Reproduce with the real join, not a loop.
- **Place maps are taken 25 at a time in one loaded maps-web page.** `initiatePdfGenerate` queues
  `jobs.saveScreenshots` chunks. They call biip-tools `POST /screenshot/batch`, which loads
  `?screenshot=1&batch=1&place=<first>` and switches places with `window.__screenshotBatch.show`.
  This takes ~1.2–1.5 s per place, against ~4.7 s for a fresh page (measured 2026-11-27), with
  pixel-identical images. The overview and informational maps keep the single-page path. Deploy
  order: maps-web → biip-tools → rusys-api.
- **A place map is cached under `utils/screenshots.ts › placeScreenshotHash`,** an md5 of the
  place id and what QGIS draws of it (see "Only place maps are reused" below). A place can change
  within the hour, so the PDF looks its image up
  by place id (`placeScreenshotKey`). The hash only names the object, so a mid-run change cannot
  fail the PDF. Reuse is the old 5 days in `temp/screenshots`.
- **A screenshot only works when maps-web and qgis-server in that environment agree on layer
  names.** A maps-web release ahead of qgis-server makes QGIS answer `LayerNotDefined`, every place
  screenshot fails, and the PDF ends as `Empty screenshots` hours later. The overview
  (`request=`) screenshot does not call `mapLayers.zoom(rusysService.id)`, so it alone survives.
- **A large PDF is bounded by the print, not by the screenshots.** For request 248 (2,217 places,
  measured locally 2026-11-27): the print took 594 s, the file was 735 MB, and browserless peaked
  at ~10 GB. That is ~4.5 MB per place, mostly decoded 1280×720 images, against a production
  browserless limit of 8G shared by every app. browserless's own `/pdf` also caps the print at
  180 s (fixed `protocolTimeout`). rusys-api building the HTML peaked at 319 MB for 2,217 places
  and 837 MB for 8,727.
- **Chrome cannot print a document of roughly 40k table rows** (measured 2026-12-01 in
  `browserless/chrome:latest` at 16G: 30k rows / 883 pages print in 109 s, 44k and 88k fail with
  `Page.printToPDF: Printing failed` at 8 GB). `pageRanges` does not help (the first 500 pages of
  the 88k document fail too), and neither do many small `<table>`s in one document. So nothing may
  put more than ~30k rows into one print, which is what `utils/pdf/parts.ts` enforces:
  - the summary (every place, then every single observation, as one run of rows) prints in windows
    of `PDF_PART_SUMMARY_ROWS` (15k) when it has more; then every window's tables get the same
    fixed column widths (`fixedWidths`, `<colgroup>`), a hidden spacer row keeps the stripes in
    step, and each window but the last ends on a part-filled page (decided 2026-12-01);
  - single observations print in parts of up to `PDF_PART_INFORMATIONAL_FORMS` (2,000) forms,
    never splitting a species (`chunkInformationalSpecies`). Each species starts a page, so these
    parts join with no visible seam; `informationalOffset` numbers a later part on.
  The species split and the summary's list rows are snapshotted beside the place ids
  (`pdf.informational.<skey>`, `pdf.informationalRows.<skey>`).
- **A nested `ctx.call` inside `getRequestHtml` still defaults to the broker's 10 s**, even though
  the action itself has `timeout: 0`. Reading every single observation of all of Lithuania
  (`getInfomationalFormsByRequest`, then `forms.find` populating `source`) passed locally and failed
  on dev with 514 `Calling 'forms.settings.sources.resolve' is skipped because timeout reached`.
  Pass `{ timeout: 0 }` to any call whose work grows with the request.
- **A failed extract is recorded, not left "kuriamas" forever.** `mixins/bullmq.mixin.ts` emits
  `jobs.exhausted` from the Worker's `failed` event when a job fails its last attempt (BullMQ 4
  counts the failed attempt in `attemptsMade`) or stalls twice (that failure never reaches the
  processor, so a `try/catch` there misses the killed container). `requests.service.ts` maps the
  job to its format (`GENERATED_DOCUMENTS › job`) and `setDocumentFailed` adds or removes it in one
  SQL statement: SHP/GDB/GPKG exhaust within seconds of each other when tools restarts, and a
  read-then-write lost marks. Saving the file or `POST /requests/:id/generate/<format>` clears it.
  A failure before this release (prod has many) left no mark: those requests need the generation
  started again.
- **A request of more than `utils/pdf/requests.ts › PDF_PART_PLACES` (400) places, or more than
  one single-observation part, prints in parts and is joined in biip-tools.**
  `jobs.requests.service.ts › listPdfParts` splits it into summary windows / places at each offset /
  informational parts. Each part prints `getRequestHtml` with `part` and `offset`, with the footer's
  numbers off (`templates/footer.ejs`, `numbers: 'none'`).
  biip-tools `POST /pdf/merge` counts every part's pages, then fetches each part again, overlays
  its numbers (from `footerHtml('only')`, label hidden) and streams it through its own
  `utils/pdf-concat.ts › PdfConcatenator`, so tools holds one part in memory and on disk whatever
  the total. Chrome numbers pages per print, which is why the numbers cannot come from the parts.
  Two parts print at a time (`PDF_PARTS_AT_ONCE`), so browserless holds ~800 places.
- **The parts must outlive the `tools.mergePdfs` call.** tools answers once it has counted them
  and fetches each again while it streams, so `printPdfInParts` removes them only when the joined
  stream finishes (`stream.finished`). Removing them when the call returned failed every merge on
  HTTP 404. `tools.service.ts › endingInEof` fails a stream that ends before `%%EOF`, so a merge
  broken mid-way is never saved as a shorter extract.
- **The merge's limits are measured, not guessed** (2026-11-30, tools at 512M): 61,857 pages /
  19.1 GB joined in 15 min at a 446 MiB peak and 1.4 GB of temp disk; `qpdf --check` passed.
  qpdf itself could not do it: its join holds ~33 KB per page (2 GB for 61k), and its classic xref
  cannot address offsets past 9.3 GB, so the file came out damaged. One Chrome print of N numbered
  pages grows with N² (20k pages 582 s), so tools prints numbers 500 pages at a time as body text
  placed where the footer would draw them, pixel-identical at 300 dpi (`NUMBERS_LAYOUT`, measured
  for portrait A4 with 50px margins and the frozen `browserless/chrome:latest` fonts).
- **A map's url can outgrow a query string.** A species' single observations are mapped by naming
  every form in `informationalForm` (2,073 forms for one species in a request of every endangered
  place, a ~50 KB url), so `tools.makeScreenshot` posts it to biip-tools `POST /screenshot`. A GET
  answered 431 and failed the whole PDF. maps-web itself posts any WMS request over 2,000
  characters to QGIS (`splitUrlIfNeeded`). Locally, `vite preview` runs on Node and needs
  `NODE_OPTIONS=--max-http-header-size=1048576`.
- **Merged PDFs are not tagged.** A single print (≤400 places) carries Chrome's structure tree
  (`/StructTreeRoot`, `/MarkInfo`); joining parts keeps `/Lang` but drops the tree.
- **Quadratic `reduce` spreads hid in the PDF path.** `getInfomationalFormsByRequest` and
  `getInformationalForms` spread the whole object or array per form: a request of every endangered
  place (53,043 places, 35,359 single observations) spent 341 s there, four times per PDF. Build
  lookups with a `Map`. The as-of history subquery also needs `placeIds` pushed into it, as
  Postgres does not push an outer id filter through `DISTINCT ON`.
- **Every print reads its places from one snapshot, never by offset.** Two thirds of PDFs are made
  on the request's receive day, when membership and order (the newest observation first) are
  still live: an observation approved mid-print moves its place to the front, and an offset read
  would then repeat one place and skip another. `generateAndSavePdf` takes the ordered ids in one
  query (`getPlaceScreenshotRefs`, `refsOnly` + `pdfOrder`), stores them as `pdf.places.<skey>`
  beside `screenshots.<skey>`, and every part and the summary table take theirs by id
  (`utils/pdf/order.ts › inSnapshotOrder`). A place that left the request since then fails the
  part, and the job retries with a new snapshot. Both keys get `PDF_SNAPSHOT_TTL` (24 h), because
  the cacher's default of 1 hour runs out in the middle of a large print, and are deleted at the end.
- **What was approved while the screenshots ran has no map yet;** `photographLateMaps` takes those
  places and single-observation groups when printing starts instead of failing the PDF as
  `Empty screenshots`. Above `LATE_PLACES_LIMIT` (250) missing places it does not try: that many
  means the screenshot jobs failed, and photographing them inline would hold the job for hours.
  During a print, `getRequestHtml` throws on a place or group with no map rather than print a
  blank one, so a group approved mid-print fails the part and the retry photographs it.
- **Each print attempt gets its own snapshot key** (`randomUUID`). A key made from the request id
  and the second let two clicks share it, and one print's cleanup deleted the other's snapshot.
  Removing the keys is best effort: they expire in 24 h, and a failure must not redo a saved PDF.
- **Only place maps are reused,** keyed by what QGIS draws: the geometry in
  `places_with_taxonomies`, or `undrawn` when the sris/inva layer filter (`deleted_at`,
  `relevant_forms_count > 0`, `species_is_hidden`) hides the place. The overview and informational
  maps are keyed by request or form ids, not by content, so `jobs.saveScreenshot` always takes them
  fresh.
- **biip-tools refuses to print a page that answered with an error.** Chrome prints a 404 or 500
  like any page, so a failing `getRequestHtml` was saved as the extract. The part checks above
  rely on this, so biip-tools must be released before this rusys-api in every environment.
- **Observations of one day are listed by form id** (`compareFormsForPdf`); the query returns
  them in no fixed order, so two prints of the same request used to disagree.
- A part numbers its places from `placesOffset + 1`, and only the part at offset 0 prints the
  heading.
- **Every section's trailing page-break sits inside that section's `if`,** so a part never
  opens on a blank page.
- **A BullMQ flow child takes the job settings of the service that calls `flow`,** not of the
  service that runs it (`mixins/bullmq.mixin.ts › flow`). The screenshot retries therefore live on
  the children in `jobs.requests.service.ts › initiatePdfGenerate`; `jobs.service.ts`'s own `job`
  block is never read for them.
- **Screenshots must wait for `networkidle0`.** maps-web keeps drawing after `#image-canvas-0`
  appears; with `domcontentloaded` the same URL gave different pixels on 1 run in 3.
- **browserless must not run with `KEEP_ALIVE`.** aadis connects over the websocket and calls
  `browser.close()`; with `KEEP_ALIVE` that browser goes back to the pool dead and is never
  replaced, so after 15 such calls every screenshot and PDF waits out `CONNECTION_TIMEOUT` while
  `/metrics` stays green. `PREBOOT_CHROME` alone relaunches it.
- **Only the request's author can edit it, and only at `RETURNED`** — an admin account
  cannot drive a request-edit flow live. See `only-the-author-can-edit-a-form` for the
  equivalent trap on forms.
