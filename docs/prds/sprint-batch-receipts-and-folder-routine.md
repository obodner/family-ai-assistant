# PRD: Multi-Receipt Batch Capture & Scheduled Receipts Folder Routine

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Builds On:** [sprint-receipt-capture-expenses.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-receipt-capture-expenses.md), [sprint-6-routines.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-6-routines.md), [sprint-drive-workspace.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-drive-workspace.md)  
**Companion PRD:** [sprint-pricewatch-watchdog.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-pricewatch-watchdog.md)  
**Status:** Draft for Review · **Date:** 2026-12-21

---

## 1. Problem & Goal

Today, TikTak AI Assistant supports **single-receipt capture** (`add_expense_receipt`): the user attaches one photo/PDF in chat, reviews a confirmation card, and on approval the file is archived in Google Drive (`קבלות YYYY`) and appended to the configured Expenses Google Sheet.

Real users accumulate **batches** of receipts (end-of-week stacks, emailed PDFs in a folder, gallery photos). Logging them one by one creates friction.

**Goal:** Expand the single-receipt tool into a complete, Watchdog-ready **Receipts Domain Module** supporting:
1. **Multi-receipt batch uploads** directly from device Documents or Gallery inside Chat (primary UX — zero repetitive Picker prompts).
2. **Scheduled Drive folder-sync routines** (Daily / Weekly / Monthly / Run Now) that pick up only new/unprocessed receipts using a watermark + dedup ledger.
3. **One unified Batch Approval Card** in chat with per-row edit/uncheck, flagged errors, duplicate warnings, and a single **Approve All** action.
4. **Watchdog-ready structured output**: every extracted receipt captures optional `lineItems[]`, `documentType` (`invoice` / `receipt` / `credit_note`), and normalized vendor fields so [sprint-pricewatch-watchdog.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-pricewatch-watchdog.md) plugs in cleanly with zero rework.

### Explicitly Out of Scope (Deferred)
- **Outgoing customer invoices** (`חשבונית מס` / `קבלה` issuance, sequential numbering, customer directory, unified income sheet).
- **Multi-receipt PDF splitting** (invariant: **1 file = 1 receipt**).
- **Auto-append without review** (MVP always stages pending approvals; never writes silently to Google Sheets).

---

## 2. Architectural Positioning

Rather than modeling this as a prompt-only "skill" or a bare OAuth "connector", it is structured as a **first-class Domain Capability** composed of three clean layers:

| Layer | Responsibility | Reuse |
|---|---|---|
| **1. Connector (existing)** | Google Drive & Sheets OAuth (`drive.file` scope), multipart upload, `spreadsheets.values.append`. | Shared across all workspace tools. |
| **2. Extraction Engine (`services/receiptExtractor.ts`)** | Multimodal structured extraction (`gemini-3.8-flash`) outputting header fields + `lineItems[]` + `documentType` + confidence. | Reused by single chat upload, batch chat upload, and folder-sync routine. |
| **3. Receipts Domain Module (`handlers/receiptBatches.ts` + `utils/receiptLedger.ts`)** | Dedup ledger, batch state machine, partial-failure handling, Watchdog hook invocation, Drive `<Year>` archiving, Sheets batch append, audit logging. | Deterministic code — never delegated to LLM math. |

---

## 3. Core Decisions (Agreed Specs)

| Topic | Decision |
|---|---|
| **Batch Approval UX** | **One summary approval card** (table of extracted rows, edit/uncheck per row, single "Approve All" button). |
| **PDFs** | Always **1 file = 1 receipt** (no page splitting in MVP). |
| **Partial Failures** | Valid receipts still queue for approval; blurry/unreadable/incomplete ones are **flagged in the same batch card** for manual edit or retry. |
| **Dedup / "Latest" Tracking** | **Watermark + Firestore dedup ledger** (`driveFileId` + SHA-256 content hash + composite key `vendor + invoiceNumber + amount`) — moving/renaming files will not re-import them. |
| **Duplicates UX** | **Show unchecked** inside the approval card with a `⚠️ כפילות` badge so the user can manually override if desired. |
| **Drive Permissions** | Stay on **`drive.file`** scope (app-created & Picker-selected files). Primary upload UX is **multi-file upload from device Documents/Gallery** inside Chat (app owns uploaded files automatically). Drive Picker remains an optional "Import from Drive" path. |
| **Folder Structure** | `TikTak AI Assistant / Receipts / <Year>` (yearly folder only — no monthly subfolders). Archive year is derived from the **receipt's invoice date** (falling back to upload date if unreadable). |
| **Routine Schedule** | **Daily**, **Weekly** (chosen day + time), **Monthly** (chosen day + time), plus **Run Now**. |
| **Notifications (No Auto-Append)** | Routine stages a pending batch approval card in chat and notifies via **Web Push** + **chat message** + **numeric badge counter** on the hamburger menu button (and `צ׳אט` item inside it). |
| **Batch Caps** | Manual chat batch: **max 10 files** per message. Routine run: **max 25 files** per run (remaining files stay pending for the next run or manual "Run Now"). |

> [!WARNING]
> **Technical Spike — `drive.file` Folder Grant Behavior:** Under Google's strict `drive.file` OAuth scope, selecting a **folder** via Google Picker does not always grant read access to files subsequently dropped into that folder via Google Drive's own UI. Before implementing Phase 2's Drive-folder watcher, run a quick verification spike. If `drive.file` blocks newly dropped files, Phase 2 supports:
> 1. **Recommended fallback (zero new scopes):** In-app multi-file upload from Documents/Gallery ("Drop/Upload to Receipts Queue") + multi-file Picker import.
> 2. **Optional upgrade:** Explicit user-approved `drive.readonly` scope strictly for automated watching of a designated Drive folder.

---

## 4. Phased Rollout

### Phase 1 — Multi-Receipt Batch in Chat + Unified Approval Card
*Zero new OAuth scopes, zero scheduler complexity. Immediately solves stacking receipts.*

1. **Chat Composer Multi-File Upload (`public/index.html`, `public/app.js`):**
   - Enable `multiple` on `#file-gallery-input` and `#file-doc-input` (keep single capture on `#file-camera-input`).
   - Show a compact **queued attachments strip** (thumbnails/chips with count `X/10` and remove buttons).
   - Enforce client + server caps: max **10 files** per batch, max **10 MB** per file, total payload guarded via chunked/per-file staging.
2. **Staged Batch Pipeline (`POST /assistant/api/receipts/batch`):**
   - Compute SHA-256 content hash per uploaded file.
   - Store raw bytes temporarily in `ephemeral_attachments/{attachmentId}` with **24-hour TTL** (extended from 15 min so batch reviews don't expire mid-day) — deleted only after verified Drive upload or explicit cancel/expiry.
   - Enqueue a bounded Cloud Tasks worker (`processReceiptBatchTask`) that extracts receipts with concurrency limit (e.g., 3 at a time) using `gemini-3.8-flash`.
   - Run dedup check against `users/{userId}/receipt_ledger`.
   - (When Watchdog is enabled) invoke the Watchdog rules engine per extracted receipt and attach alert badges/notes directly to each row in the batch card.
3. **Unified Batch Approval Card (Chat UI):**
   - Header: `"נמצאו 7 קבלות · 5 תקינות · 1 כפילות · 1 דורשת בדיקה"` (+ Watchdog alert summary count when enabled).
   - Rows list (each row has checkbox, status badge, editable fields):
     - **Valid (`✅ תקין`):** checked by default.
     - **Duplicate (`⚠️ כפילות`):** unchecked by default, user can check to override.
     - **Needs Review (`⚠️ חסר מידע` / unreadable):** unchecked, inline edit form (vendor, invoice#, date, amount, group, type, description) or "Retry / Skip".
     - **Watchdog Alert (`🛡️ חריגה`):** displays inline overcharge/math/credit warning chip with expand link (defined in `sprint-pricewatch-watchdog.md`).
   - Primary actions: **✅ אשר את המסומנים (X)**, **❌ בטל אצווה**.
   - On Approve: server uploads each approved file into `TikTak AI Assistant / Receipts / <invoiceYear>` as `<vendor> <DD-MM-YYYY>.<ext>`, appends all approved rows in one `spreadsheets.values.append` batch call (with formula-injection sanitization and `=HYPERLINK(...)` in `תמונה`), writes entries into `receipt_ledger`, records Watchdog price history (if enabled), and deletes verified `ephemeral_attachments`.
   - Replies with a concise confirmation + clickable link to the Expenses Sheet.

### Phase 2 — Scheduled Folder-Sync Routine + Notifications & Sync History
*Reuses the exact Phase 1 batch extraction, dedup ledger, and Batch Approval Card pipeline.*

1. **Settings UI (`⚙️ הגדרות` → `לכידת קבלות להוצאות`):**
   - Target Expenses Google Sheet (existing selector).
   - Source Receipts Folder / Queue selector (existing Picker button + clear note on `drive.file` access).
   - **Receipts Routine Schedule:**
     - Enabled toggle (`Off` / `On`).
     - Frequency: `יומי` (Daily) / `שבועי` (Weekly — weekday picker) / `חודשי` (Monthly — day of month 1–28).
     - Time of day (`Asia/Jerusalem`).
     - **"הרץ עכשיו" (Run Now)** button.
2. **Routine Worker (`receipt_folder_sync`):**
   - Integrates with `routineSchedulerTick` in `routines.ts`.
   - Queries accessible files in the watched folder created/modified after `lastSuccessfulRunMs` (with a safety lookback buffer, e.g., 24h) — capped at **25 files per run**.
   - Filters out any `driveFileId` or `contentHash` already marked `approved` in `receipt_ledger` (and skips files already staged in an open pending batch).
   - If **0 new files** are found: writes a quiet `sync_runs` entry and does **not** spam the user (optional muted log line only).
   - If **≥ 1 new files** are found: creates a `receipt_batches/{batchId}` pending card in chat, advances `lastSuccessfulRunMs` only after extraction succeeds, and triggers:
     - **Chat message** with the unified Batch Approval Card.
     - **Web Push notification** (`"נמצאו X קבלות חדשות ממתינות לאישור"`).
     - **Badge counter** on the hamburger menu button (`#nav-menu-btn`) and on `#tab-chat`, cleared automatically when pending batch count hits 0.
3. **Documents Tab (`📁 מסמכים` → `גיליונות הוצאות`):**
   - Add a compact **"היסטוריית סנכרון קבלות"** (Recent Sync Runs) list showing date, trigger (`אוטומטי` / `ידני`), counts (`נמצאו / אושרו / כפילויות / שגיאות`), and status.

---

## 5. Data Model (Firestore — Admin SDK Only for Sensitive Collections)

- **`users/{userId}/config/preferences`** (extend existing):
  - `receiptRoutineEnabled?: boolean`
  - `receiptRoutineFrequency?: "daily" | "weekly" | "monthly"`
  - `receiptRoutineDay?: number` (`0–6` for weekly, `1–28` for monthly)
  - `receiptRoutineTime?: string` (`"HH:mm"` in `Asia/Jerusalem`)
  - `receiptSourceFolderId?: string | null`
  - `receiptSourceFolderName?: string | null`
  - `receiptLastSyncMs?: number | null`
- **`users/{userId}/receipt_batches/{batchId}`**:
  - `status`: `"extracting" | "pending_approval" | "partially_approved" | "approved" | "cancelled" | "failed"`
  - `source`: `"chat_upload" | "drive_routine" | "drive_manual"`
  - `createdAt`, `expiresAt` (7 days for routine batches, 24h for chat uploads)
  - `summary`: `{ total, valid, duplicate, needsReview, watchdogAlerts }`
  - `items[]`: per-receipt state (`itemId`, `attachmentId?`, `driveFileId?`, `contentHash`, `status`, `checked`, `extracted`, `duplicateOf?`, `errorReason?`, `watchdogSummary?`)
- **`users/{userId}/receipt_ledger/{ledgerId}`**:
  - Keyed/indexed by `contentHash`, `driveFileId`, and composite `vendorNorm + invoiceNumber + amount`.
  - Records `{ batchId, sheetRowId?, driveArchiveFileId, invoiceDate, vendor, invoiceNumber, amount, currency, approvedAt }`.
- **`users/{userId}/receipt_sync_runs/{runId}`**:
  - `{ trigger: "scheduled" | "manual", startedAt, finishedAt, scanned, queued, skippedDuplicate, failed, batchId?, status }`
- **Security Rules (`firestore.rules`):**
  - `receipt_batches`, `receipt_ledger`, `receipt_sync_runs`: client access `allow read, write: if false;` (served strictly through authenticated `/assistant/api/receipts/**` endpoints with `resolveSession` + `verifyAllowedOrigin`).

---

## 6. Security, Privacy & Reliability Guardrails

- **Prompt Injection Defense:** Receipt text/OCR is untrusted external content — strictly passed as JSON data fields, never concatenated into system instructions.
- **Sheets Formula Injection:** All cell strings pass through `sanitizeSheetCell()` before `spreadsheets.values.append`.
- **Verified Deletion:** `ephemeral_attachments` rows are deleted **only after** Drive upload returns a valid `fileId` + `webViewLink` and Sheet append succeeds (or on explicit user cancel / TTL expiry).
- **Idempotency:** Approving a batch uses a Firestore transaction on `receipt_batches/{batchId}` (`status === "pending_approval"`) so double-tapping **Approve All** never duplicates Drive files or Sheet rows.
- **Multi-Tenant Isolation:** Every collection path is scoped under `users/{session.userId}/...` with server-side ownership checks.
- **Cost Control:** Bounded concurrency (3), per-batch caps (10 chat / 25 routine), `gemini-3.8-flash` for extraction, audit-logged token usage via `recordMonthlyUsageAndCheckAlerts`.

---

## 7. API Endpoints (Additions to `assistantApi`)

- `POST /assistant/api/receipts/batch` — upload/stage 1–10 receipts for batch extraction.
- `GET /assistant/api/receipts/batches/pending-count` — lightweight count for the hamburger menu badge.
- `GET /assistant/api/receipts/batches/:batchId` — load full batch card state.
- `POST /assistant/api/receipts/batches/:batchId/approve` — approve selected items (with inline edits).
- `POST /assistant/api/receipts/batches/:batchId/cancel` — cancel batch & delete staged attachments.
- `POST /assistant/api/receipts/sync/run` — trigger manual folder-sync run (`Run Now`).
- `GET /assistant/api/receipts/sync/runs` — list recent sync runs for Documents tab.

---

## 8. Success Metrics

- **Time-to-log 5 receipts:** < 30 seconds end-to-end (vs. ~3–4 minutes one-by-one).
- **Duplicate prevention rate:** ≥ 99% of re-uploaded or re-scanned identical files flagged unchecked.
- **Partial-failure resilience:** 100% of valid receipts in a mixed batch still proceed to approval.
- **Zero silent writes:** 0 unapproved rows appended to Google Sheets in MVP.
