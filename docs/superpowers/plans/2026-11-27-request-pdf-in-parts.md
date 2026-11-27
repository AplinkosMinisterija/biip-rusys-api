# Request PDF In Parts Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A request PDF of any size (up to every place in production, 58,999) is produced as one
PDF with continuous page numbers. It looks like today's PDFs and stays within browserless 16G and
rusys-api 2G.

**Architecture:** Up to 400 places nothing changes: one print, as today. Above that, rusys-api
prints the same document in parts:
- the summary (cover, overview map, legend, the places table, the informational list);
- the places, 400 per part;
- the informational sections.

Each part is printed with the footer's left side only. biip-tools joins the parts with `qpdf`,
prints an N-page blank document whose footer has only the `pageNumber/totalPages` side, and
overlays it with `qpdf --overlay`, so the numbers run 1…N in today's position and font. Every
rusys-api step reads places in pages of 400, so its memory no longer grows with the request.

**Tech Stack:** Moleculer + EJS (rusys-api), biip-tools (Moleculer, puppeteer 20.9 over the
browserless websocket, `qpdf` 12 from Alpine), MinIO presigned handover (the vector-export
pattern).

**Spec:** the user's decisions of 2026-11-27: one big PDF, normal page numbering, it must look like
the old PDFs, resources stay 16G/2G (biip-infra#559).

## Global Constraints

- A PDF for ≤ 400 places is produced exactly as today: same URL, same template output, one print.
- A PDF for > 400 places must match the single-print PDF of the same request page for page:
  - same page count;
  - every page pixel-identical when rendered with `pdftoppm -r 40`, except the cover's
    `dateNowFull` line, which depends on the minute it was rendered.
- No step holds more than 400 places' worth of forms in memory.
- `PDF_PART_PLACES = 400`. 400 × ~4.5 MB ≈ 1.8 GB in browserless, and a part prints in ~110 s.
- biip-tools fetches part PDFs only from allow-listed hosts (the vector-export source check).
- The tools Docker image gains `qpdf` and nothing else.
- Builds on the batch-screenshots branches (rusys-api `perf/batch-screenshots`, biip-tools
  `fix/pdf-protocol-timeout`).

## Review Focus

1. A part boundary that adds or drops a blank page, which would shift every later page number.
   Test: the identity gate compares page counts and every page.
2. A place's running number (`index`) in the second and later parts: it must continue, not restart
   at 1. Test: a rendering test on the places part with `offset: 400`.
3. A request with no informational forms, an invasive request (no informational section), and a
   request whose place count is an exact multiple of 400. Test: the parts list in a unit test for
   each case.
4. A part that fails to print: no merged PDF is saved, the temp objects are removed, and the job
   retries. Test: makePdf rejects → saveGeneratedPdf not called, removeObjects called.
5. The numbering overlay page count differing from the merged count. Test: biip-tools throws
   instead of saving a PDF with shifted numbers.

---

### Task 1: rusys-api reads places in pages for the PDF

**Files:**
- Modify: `utils/pdf/requests.ts` (`getRequestData` takes `placesRange?: { offset: number; limit: number }`; new `getPlaceTableRows`, `getPlaceScreenshotRefs`)
- Modify: `services/jobs.requests.service.ts` (`initiatePdfGenerate` and the empty-screenshot check use the refs, not full places)
- Test: `services/jobs.requests.service.spec.ts`

**Interfaces:**
- Produces: `getPlaceScreenshotRefs(ctx, requestId, date): Promise<Array<{ id: number; hash: string }>>`.
  It pages `requests.getPlacesByRequest` by `PDF_PART_PLACES`.
  `getPlaceTableRows(ctx, requestId, opts): Promise<Array<{ placeCode; placeAreaText; placeLastObservedAt; species }>>`.

- [ ] **Step 1: Failing tests:** `initiatePdfGenerate` builds its place chunks from `getPlaceScreenshotRefs` (`getRequestData` mocked with `loadPlaces: false` expected); 900 refs give 36 chunks of 25.
- [ ] **Step 2: Implement.** Page with `limit/offset`, which `getPlaces` and `getPlacesByRequest` already take.
- [ ] **Step 3:** Run `npx jest && npx tsc --noEmit && yarn lint`. Commit `perf: read a request's places in pages for its PDF`.

### Task 2: rusys-api renders the PDF HTML by part

**Files:**
- Modify: `templates/request-pdf.ejs` (wrap the summary, places and informational sections in `sections.*`; place index `placesOffset + index + 1`; the `Radavietės` heading only when `placesOffset === 0`)
- Modify: `templates/footer.ejs` (`numbers`: `'both'` default, `'none'` keeps an empty right side, `'only'` hides the left text with `visibility: hidden`)
- Modify: `services/jobs.requests.service.ts` › `getRequestHtml` (params `part?: 'summary' | 'places' | 'informational'`, `offset?: number`)
- Test: `services/jobs.requests.service.spec.ts` (render the template)

- [ ] **Step 1: Failing tests:**
  - with `part: 'places', offset: 400`, the first place is numbered `401.` and there is no `Radavietės` heading;
  - with no `part`, the output equals today's template output for the same data (snapshot of today's render, taken before the change);
  - `footer.ejs` in `'none'` mode has no `pageNumber`, and in `'only'` mode has `visibility: hidden` on the left text.
- [ ] **Step 2: Implement.** Full document: `sections = { summary: true, places: true, informational: true }`, `placesOffset = 0`.
- [ ] **Step 3:** Run the gates. Commit `feat: render a request PDF one part at a time`.

### Task 3: biip-tools joins parts and numbers the pages

**Files:**
- Modify: `biip-tools/services/pdf.service.ts` (action `merge`, REST `POST /pdf/merge`; print logic shared with `create`)
- Modify: `biip-tools/Dockerfile` (`apk add qpdf`)
- Test: `biip-tools/services/pdf.service.spec.ts`

**Interfaces:**
- Produces: `pdf.merge({ parts: string[] (allow-listed urls, 1–1000), footer, header?, width, height, margin, landscape })`, which returns an `application/pdf` stream.

- [ ] **Step 1: Failing tests** (puppeteer and `execFile` mocked):
  - qpdf is called to join the parts in order;
  - the numbering document is printed with the given footer and as many pages as the joined PDF;
  - a page-count mismatch rejects;
  - a part url outside the allow-list rejects before any download;
  - the temp directory is removed after the stream ends.
- [ ] **Step 2: Implement.** Work in `mkdtemp`. Stream each part to a file. Run `qpdf --empty --pages … -- merged.pdf`, `qpdf --show-npages`, then print N blank pages via `page.setContent`, then `qpdf merged.pdf --overlay numbers.pdf -- final.pdf`.
- [ ] **Step 3:** Run `yarn jest && yarn lint && yarn build`, and build the Docker image. Commit `feat: join PDF parts and number their pages`.

### Task 4: rusys-api prints a large PDF in parts

**Files:**
- Modify: `services/tools.service.ts` (action `mergePdfs` → `POST /pdf/merge`)
- Modify: `services/jobs.requests.service.ts` › `generateAndSavePdf` (≤ 400 places: today's single print; otherwise print the parts with `footer numbers: 'none'`, upload each as a presigned temp object, call `tools.mergePdfs` with `footer numbers: 'only'`, save, and remove the temp objects in `finally`)
- Test: `services/jobs.requests.service.spec.ts`

- [ ] **Step 1: Failing tests:**
  - 400 places → one `tools.makePdf`, no merge;
  - 401 places → parts `summary`, `places@0`, `places@400`, `informational`;
  - invasive → no informational part;
  - 800 places → exactly two place parts;
  - a failed part → nothing saved and the temp objects removed.
- [ ] **Step 2: Implement.**
- [ ] **Step 3:** Run the gates. Commit `feat: print a large request PDF in parts`.

### Task 5: identity gate and end to end

- [ ] **Step 1:** Local stack: rusys-api on the prod-copy database, biip-tools in its Docker image with qpdf, browserless on the host network, maps-web preview. For request 194 (525 places), generate the PDF through the single path (parts disabled) and through parts.
  - Compare page counts.
  - Run `pdftoppm -r 40` on both and diff every page.
  - Expected: equal counts, 0 differing pixels outside the cover's date line.
- [ ] **Step 2:** Request 248 (2,217 places) through parts. Record the time, the peak memory of browserless and rusys-api, and the size.
- [ ] **Step 3:** Update `docs/areas/requests.md`, then open the PRs.
