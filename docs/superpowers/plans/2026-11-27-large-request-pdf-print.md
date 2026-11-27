# Large Request PDF Print Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A request PDF with thousands of places prints instead of failing. The PDF itself stays
byte-for-byte the same kind of document as today.

**Architecture:** biip-tools stops printing through browserless's `/pdf` HTTP API, whose puppeteer
call is capped by a fixed 180 s `protocolTimeout` (puppeteer 21.9 in browserless 1.61; it is not
configurable). Instead it connects to the same browserless over the websocket with its own
`puppeteer-core`, sets `protocolTimeout` itself, and runs exactly what browserless `/pdf` runs for
our parameters: `page.goto(url, gotoOptions)` and then `page.pdf(options)`. rusys-api gets 2G of
memory instead of 512M, because it builds the whole PDF HTML in one process (837 MB peak measured
for 8,727 places).

**Tech Stack:** biip-tools (Moleculer), puppeteer-core 21.9.0 (the browserless image's puppeteer),
browserless/chrome v1 websocket endpoint (`CHROME_WS_ENDPOINT`, already set for tools in
biip-infra), biip-infra compose.

**Spec:** the user chose "A+C" on 2026-11-27. Evidence: the local e2e for request 248 (2,217
places) failed with `ProtocolError: Page.printToPDF timed out. Increase the 'protocolTimeout'`
after 210 s.

## Global Constraints

- The PDF options stay as today: `format: 'A4'`, width/height, `displayHeaderFooter: true`,
  header/footer templates, margins, landscape. Navigation waits for `networkidle0` with a 600 s
  timeout. Only the transport changes.
- browserless also kills a session after `CONNECTION_TIMEOUT` (600 s in biip-infra). The websocket
  URL passes `?timeout=` for the print session so that a long print is not killed.
- Each connection is closed on success and on failure (`browser.close()`), so no Chrome is left
  behind.
- A new dependency is pinned to an exact version, and its gzip size is reported in the PR.

## Review Focus

1. A print that takes longer than 10 minutes must not be cut by browserless's `CONNECTION_TIMEOUT`. Test: the websocket URL carries `timeout`.
2. browserless being unreachable or returning an error must still reject with a message containing what failed. Test: connect rejects → action rejects.
3. A page that never reaches `networkidle0`: the print fails after the 600 s goto timeout, and the browser is closed. Test: goto rejects → `close` called.
4. Small PDFs: unchanged output. Test: on a local stack, the PDF of request 248 (2,217 places) succeeds, and a small request's PDF has the same page count as through `/pdf`.

---

### Task 1: biip-tools prints over the websocket with its own protocol timeout

**Files:**
- Modify: `biip-tools/services/pdf.service.ts` › `create`
- Modify: `biip-tools/package.json` (`puppeteer-core` `21.9.0`)
- Test: `biip-tools/services/pdf.service.spec.ts`

**Interfaces:**
- Produces: the same `POST /tools/pdf` contract (same params, `application/pdf` stream).

- [ ] **Step 1: Failing tests** (`puppeteer-core` mocked; `connect` resolves a fake browser whose page records calls):
  - `it('connects with a protocol timeout longer than browserless's default')`: `connect` is called with `protocolTimeout` > 180000, and a `browserWSEndpoint` whose `timeout` query parameter is at least that.
  - `it('navigates and prints with today's options')`: `goto(url, { waitUntil: 'networkidle0', timeout: 600000 })`, then `pdf` or `createPDFStream` with `{ format: 'A4', displayHeaderFooter: true, footerTemplate, headerTemplate, margin: { top: '50px', ... }, landscape: false, width, height }`.
  - `it('closes the browser when navigation fails')`.
- [ ] **Step 2: Run** `yarn jest services/pdf.service.spec.ts`. Expected: FAIL.
- [ ] **Step 3: Implement.** `PDF_PROTOCOL_TIMEOUT_MS = 30 * 60 * 1000`. Return the PDF stream and close the browser when the stream ends or errors.
- [ ] **Step 4: Run** `yarn jest && yarn lint && yarn build`, then `yarn install --frozen-lockfile`. Expected: green.
- [ ] **Step 5: Verify locally.** The e2e of request 248 produces a PDF. Record the print time and size.
- [ ] **Step 6: Commit** `fix: print a large PDF past browserless's 180 s protocol timeout`.

### Task 2: rusys-api memory 512M → 2G

**Files:**
- Modify: `biip-infra/environments/base/docker-compose.yml` › `rusys-api.deploy.resources` (limit `2G`, reservation `512M`)

- [ ] **Step 1:** Edit it and validate the YAML. Run `deploy-premortem`.
- [ ] **Step 2: Commit** `perf(rusys): give rusys-api room to build a large request PDF`.
