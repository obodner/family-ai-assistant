# PRD — Phase 1: Generic "Spaces" Engine (`מרחבים`) & RTL Renderer

**Parent PRD:** [spaces-engine-prd.md](spaces-engine-prd.md)  
**Status:** Review Fixes Applied · Ready for Final Sign-Off · **Date:** 2026-12-26  
**Scope:** Generic data model, wildcard `firestore.rules` (including B1 fix), concrete `zod` schemas, `seedKey` recipe, **12 core actions**, PWA `מרחבים` navigation, Spaces Library, generic Hebrew RTL Space page, Pause & Delete lifecycle, and emulator/IDOR/unit tests.

---

## 1. Goal

Build the reusable, schema-driven **Spaces (`מרחבים`)** engine from day one so **any** living mini-app (Subscription Tracker, Birthdays & Meetups, Project Tracker, Shared Shopping List, Budget, Trip Planner) runs on the exact same Firestore structure, security rules, backend actions, and generic Hebrew RTL renderer — with zero dynamic React/JS code generation and zero per-Space rule edits.

### Callers in Phase 1
- **UI (via `assistantApi` REST endpoints):** verified by `resolveSession`.
- **Internal Routines / Background Jobs (server-side only):** call `upsertRecord` directly via Admin SDK.
- *(Chat `"Agent"` tool bindings are intentionally out of scope for Phase 1.)*

---

## 2. Generic Firestore Data Model (`zod`-Validated)

### Collection Paths & Globally Unique IDs (B7 Fix)
- **Private Spaces (default):**
  - Metadata & schema: `users/{userId}/spaces/{spaceId}`
  - Records: `users/{userId}/spaces/{spaceId}/records/{recordId}`
- **Family-Shared-Ready Spaces (`scope: 'family_shared'`):**
  - Metadata & schema: `family_shared/{familyId}/spaces/{spaceId}`
  - Records: `family_shared/{familyId}/spaces/{spaceId}/records/{recordId}`
- **ID Generation (No Hebrew Slug Failures):**
  - For user-created Spaces, `spaceId` is **server-generated and globally unique** (e.g., `sp_<16-char base36/nanoId>`) so private and `family_shared` Spaces never collide across roots or multiple families.
  - Reserved deterministic ID `'subscriptions'` is permitted strictly inside a private user's own `users/{userId}/spaces/subscriptions`.
  - Every API route resolves Space location using `{ scope, familyId? }` lookup backed by a server-side ownership/membership check (no guessing from bare `spaceId`).

### Limits & Cached Counters
- Max **500 records** per Space (API rejects over-cap inserts with clear Hebrew error).
- Max **25 fields** and **10 statuses** per Space schema.
- String field caps: `name` ≤ 120 chars, `text` ≤ 200 chars, `note` ≤ 500 chars, `description` ≤ 300 chars.
- Pagination: `listRecords` supports `limit` (default `100`, max `500`) + cursor token.
- Cached counters on `SpaceMeta`: `recordCount`, `newCount`, `flagCount`, `statusCounts: Record<string, number>` (updated atomically on mutations so the Spaces Library never scans every record subcollection).

### Space Metadata Schema (`SpaceMetaSchema`)
| Field | Type | Description |
|---|---|---|
| `id` | `string` | Server-generated ID (or reserved `'subscriptions'` for private user). |
| `title` | `string` (1–80 chars) | Hebrew display name. |
| `description` | `string` (0–300 chars) | Short purpose summary. |
| `icon` | `enum` (safe emoji allowlist) | Displayed in Library & header. |
| `scope` | `'private' \| 'family_shared'` | Controls Firestore root path and ACL checks. |
| `familyId` | `string?` | Required when `scope === 'family_shared'`. |
| `createdBy` | `string` | `userId` of creator (required for `family_shared` delete permissions). |
| `syncPipelineId` | `string?` | Optional named backend sync pipeline (e.g., `'gmail_subscriptions'`). |
| `linkedRoutineId` | `string?` | Optional link to a Settings routine (stays unset until opted in). |
| `fields` | `SpaceFieldDef[]` (1–25) | `{ key, label, type, role?, required?, options?, showInCard? }` where `type` is `'text' \| 'number' \| 'currency' \| 'date' \| 'select' \| 'boolean' \| 'note'`. |
| `statuses` | `SpaceStatusDef[]` (1–10) | `{ key, label, color, isDefaultNew?, isDefaultManual?, isArchived? }` (`color`: `'green' \| 'amber' \| 'red' \| 'blue' \| 'gray'`). |
| `summaryConfig` | `SummaryConfigSchema?` | Concrete `zod` shape (defined below). |
| `sections` | `SpaceSectionDef[]?` | Concrete `zod` shape (defined below). |
| `noHardDelete` | `boolean` | When `true`, hides hard delete for **individual records** (does not block deleting the entire Space). |
| `isPaused` | `boolean` | Independent of `routine.enabled`. When `true`, linked routines skip updates & alerts; manual use continues. |
| `lastExternalUpdate` | `{ source: string, timestamp: Timestamp }?` | Updated by `upsertRecord`. |
| `lastSuccessfulSyncAt` | `Timestamp?` | Sync watermark — advances **only** after a complete sync run. |
| `lastSyncError` | `{ code: string, messageHe: string, timestamp: Timestamp }?` | Cleared on next successful sync (distinguishes errors like token expiry from `"nothing new"`). |
| `recordCount` / `newCount` / `flagCount` / `statusCounts` | numbers / map | Cached Library counters. |
| `createdAt` / `updatedAt` | `Timestamp` | Server timestamps. |

#### Explicit Field Roles (`role` on `SpaceFieldDef`)
Generic engine logic never hardcodes subscription field names like `amount` or `currency`. Instead, schemas assign optional semantic roles:
- `'primaryAmount'` — numeric/currency value checked by `upsertRecord` mismatch detection and `summaryConfig`.
- `'currency'` — currency code (`'ILS' | 'USD' | 'EUR' | 'OTHER'`).
- `'cadence'` — recurrence bucket (`'monthly' | 'yearly' | 'weekly' | 'usage-based'`).
- `'dueDate'` — primary upcoming date (e.g., `nextRenewalDate`).
- `'secondaryDueDate'` — secondary upcoming date (e.g., `freeTrialEndDate`).
- `'receiptDate'` — last evidence/receipt date (e.g., `lastReceiptDate`).

#### Concrete `SummaryConfigSchema` (`zod`)
```ts
const SummaryConfigSchema = z.object({
  mode: z.enum(["sum_by_role"]),
  amountFieldKey: z.string(),
  currencyFieldKey: z.string().optional(),
  cadenceFieldKey: z.string().optional(),
  includedStatuses: z.array(z.string()).min(1),
  includedCadence: z.string().optional(),      // e.g. "monthly"
  primaryCurrency: z.string().optional(),      // e.g. "ILS"
  primaryLabelHe: z.string().max(80),
  excludedBuckets: z.array(z.object({
    key: z.enum(["review", "yearly", "weekly", "foreign_currency", "usage_based"]),
    labelHe: z.string().max(40),
  })).optional(),
});
```

#### Concrete `SpaceSectionDefSchema` (`zod`)
```ts
const SpaceSectionDefSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  titleHe: z.string().min(1).max(60),
  statuses: z.array(z.string()).min(1).optional(),
  dateRole: z.enum(["dueDate", "secondaryDueDate", "nearest_of_due_dates"]).optional(),
  withinDays: z.number().int().min(1).max(365).optional(),
  excludeIdsFromPreviousSections: z.boolean().default(true),
  sortOrder: z.enum(["date_asc", "date_desc", "new_first"]),
  nullDateOrder: z.enum(["last", "first"]).default("last"),
  maxItems: z.number().int().min(1).max(50).default(10),
});
```

### Space Record Schema (`SpaceRecordSchema`)
Single location for every property — **no duplication between envelope and `fields`**:
- `id`: string (deterministic hash of `seedKey` for routine upserts inside a transaction; server-generated ID for manual adds).
- `name`: string (≤ 120 chars; primary display title — **not** repeated in `fields`).
- `unknownNote`: `string | null` (≤ 300 chars; envelope property — **not** repeated in `fields`).
- `seedKey`: `string | null` (normalized deduplication key — recipe below).
- `status`: string (must exist in `space.statuses[].key`).
- `fields`: `Record<string, string | number | boolean | null>` (validated strictly against `space.fields`).
- `createdSource`: `'user' | string` (original creator source, never lost when user edits a note).
- `userEditedFields`: `string[]` (tracks every field key + `'name'` + `'unknownNote'` manually edited by the user, so routine `upsertRecord` protects them).
- `isNew`: `boolean`
- `priceChanged`: `boolean`
- `detectedAmount`: `number | null`
- `detectedCurrency`: `string | null`
- `dismissedAmount`: `number | null` (remembered when user picks `'keep'`, preventing repeat flags).
- `dismissedCurrency`: `string | null`
- `chargedAfterCancel`: `boolean`
- `cancellationDetected`: `boolean`
- `lastSourceMessageId`: `string | null` (evidence pointer to Gmail message ID when applicable).
- `lastSourceSender`: `string | null` (sanitized sender display/domain).
- `lastUpdatedAt` / `createdAt`: `Timestamp`

---

## 3. Normalization & `seedKey` Recipe (Defined Here for Phases 1 & 2)

1. **Name Normalization (`normalizeEntityName`):**
   - Lowercase, trim, collapse whitespace, strip Unicode directional marks, strip common corporate/domain suffixes (`.com`, `.co.il`, `.io`, `inc.`, `ltd.`), strip punctuation except spaces/hyphens.
   - Example: `"NETFLIX.COM"` → `"netflix"`, `"Netflix"` → `"netflix"`.
2. **`seedKey` Recipe:**
   - Format: `<normalizedVendor>::<accountHintOrPlanOrDefault>` (e.g., `apple::icloud_200gb`, `apple::apple_music`, `netflix::default`).
   - **Two subscriptions from one vendor:** When distinct plan names, receipt descriptors, or account hints exist (e.g., two Google/Apple/Netflix accounts), they produce distinct `seedKey` suffixes and stay separate records.
   - **Refunds & Failed Payments:** Never create a new subscription record or overwrite stored `amount`. Refunds/failed payments are classified separately and ignored for pricing updates (failed payments may produce a note/alert in Phase 2 when relevant).
3. **Match Order in `upsertRecord`:**
   1. Exact match on `seedKey` (when incoming payload has one).
   2. Exact match on `normalizeEntityName(record.name)` **only if** the existing record has `seedKey === null` (e.g., a manually added item later found in Gmail) — if matched, backfill `seedKey` without overwriting `userEditedFields` or `status`.
   3. Otherwise, create a new record with deterministic ID derived from `seedKey` inside a Firestore transaction (prevents duplicates when scan and routine overlap).

---

## 4. Security Rules (`firestore.rules`) — Including B1 Fix

**B1 Fix (CRITICAL):** Existing rule `match /family_shared/{familyId}/{subcollection}/{docId}` grants `allow read, write: if isFamilyMember(familyId);`, which also matches `family_shared/{familyId}/spaces/{spaceId}` and overrides a later `allow write: if false`. Exclude `spaces` explicitly:

```firestore
// Shared family space (lists, events) — EXCLUDE spaces (Admin SDK writes only)
match /family_shared/{familyId}/{subcollection}/{docId} {
  allow read, write: if isFamilyMember(familyId) && subcollection != 'spaces';
}

// Private Spaces (owner read; Admin SDK writes enforce zod & invariants)
match /users/{userId}/spaces/{spaceId}/{document=**} {
  allow read: if isOwner(userId);
  allow write: if false;
}

// Family-Shared Spaces (active family member read; Admin SDK writes)
match /family_shared/{familyId}/spaces/{spaceId}/{document=**} {
  allow read: if isFamilyMember(familyId);
  allow write: if false;
}
```

- Because TikTak's PWA uses `assistantApi` (`resolveSession`) rather than Firebase Client Auth, **API IDOR tests prove runtime tenant isolation**, while **Firestore emulator tests prove direct client writes are denied** (including `family_shared/{familyId}/spaces/{spaceId}`).

---

## 5. Published Generic Space Actions (12 Actions in Phase 1)

| # | Action | Endpoint (`assistantApi`) | Behavior & Invariants |
|---|---|---|---|
| 1 | `listSpaces` | `GET /assistant/api/spaces` | Returns private Spaces + accessible `family_shared` Spaces using cached counters (`recordCount`, `newCount`, `flagCount`, `statusCounts`). |
| 2 | `createSpace` | `POST /assistant/api/spaces` | Validates `SpaceMetaSchema`; generates globally unique `spaceId` (or allows reserved `'subscriptions'` private); clears tombstone if recreating a deleted template; sets `createdBy`. |
| 3 | `updateSpace` | `PATCH /assistant/api/spaces/:spaceId` | Updates title/description/icon/fields/statuses/summary/sections. **Migration safety:** blocks removing a status or field that still has existing records unless an explicit remap target is supplied. |
| 4 | `listRecords` | `GET /assistant/api/spaces/:spaceId/records` | Supports pagination (`limit`, `cursor`). Returns Space metadata + records. |
| 5 | `setRecordStatus` | `POST /assistant/api/spaces/:spaceId/records/:recordId/status` | Validates `status` against `space.statuses`; persists new `status`, auto-clears `isNew: false` (and `cancellationDetected: false` if confirming/archiving), updates cached counters. |
| 6 | `acknowledgeNew` | `POST /assistant/api/spaces/:spaceId/records/:recordId/acknowledge` | Clears **only** `isNew: false` (or `cancellationDetected: false` when `target: 'cancellation'`). Never changes `status` or amount. |
| 7 | `resolvePriceChange` | `POST /assistant/api/spaces/:spaceId/records/:recordId/resolve-price` | Body: `{ decision: 'accept' \| 'keep' }`.<br>• `'accept'`: updates `primaryAmount` / `currency` to `detectedAmount` / `detectedCurrency`, clears `priceChanged: false`, `dismissedAmount: null`.<br>• `'keep'`: keeps stored amount/currency, saves `dismissedAmount` + `dismissedCurrency`, clears `priceChanged: false` (so next run won't re-flag the same amount+currency). |
| 8 | `addRecord` | `POST /assistant/api/spaces/:spaceId/records` | UI-only manual add. Validates fields & caps; sets `createdSource: 'user'`, default manual status, `isNew: false`, `userEditedFields` for provided fields. |
| 9 | `updateRecord` | `PATCH /assistant/api/spaces/:spaceId/records/:recordId` | UI-only manual edit. Appends edited keys to `userEditedFields` (preserving original `createdSource`); clears `priceChanged` if user directly edits amount/currency. |
| 10 | `upsertRecord` | *(Internal server-only)* | Runs under per-Space sync lock + transaction.<br>• If `space.isPaused === true`, returns `{ outcome: 'unchanged', recordId: null }`.<br>• Matches by `seedKey` or normalized `name` (when existing `seedKey == null`).<br>• **New record:** default review status, `isNew: true`, `createdSource: source`. Returns `{ outcome: 'created', recordId }`.<br>• **Existing record:** never changes `status`; skips keys in `userEditedFields` **except** replacing a **past** `dueDate` with a newer receipt date; ignores receipts older than stored `receiptDate`.<br>• **Amount/currency mismatch:** compares both `amount` and `currency` (`10 USD` ≠ `10 ILS`). If different from stored **and** not equal to `(dismissedAmount, dismissedCurrency)`, sets `priceChanged: true`, `detectedAmount`, `detectedCurrency`. Returns `{ outcome: 'priceChanged', recordId }`.<br>• **Charge after cancel:** if existing `status` is archived (`cancelled`) and a newer paid charge arrives, keeps `status`, sets `chargedAfterCancel: true`, clears `cancellationDetected: false`. Returns `{ outcome: 'chargedAfterCancel', recordId }`.<br>• **Cancellation signal:** if cancellation email arrives, keeps `status`, sets `cancellationDetected: true`. Returns `{ outcome: 'cancellationDetected', recordId }`.<br>• Otherwise returns `{ outcome: 'unchanged', recordId }`. Strips `undefined` before writing. |
| 11 | `setSpacePaused` | `POST /assistant/api/spaces/:spaceId/pause` | Toggles `space.isPaused` **independently** of `routine.enabled`. Freezes linked routine updates/alerts while keeping manual use intact. |
| 12 | `deleteSpace` | `DELETE /assistant/api/spaces/:spaceId` | Requires `confirm: true`. Acquires sync lock (prevents orphan writes during deletion). Chunked recursive delete of `records` + Space doc. If `linkedRoutineId` exists, applies `linkedRoutineAction: 'pause' \| 'delete'` (default `'pause'`) **and clears `routine.linkedSpaceId`**. For reserved `'subscriptions'`, writes a tombstone so lazy provisioning won't re-create it. For `family_shared`, checks `createdBy === userId`. |

*(Action #13, `promoteRoutineToSpace`, is specified in Phase 3.)*

---

## 6. PWA UI & Navigation (Hebrew, Full RTL, Mobile-First)

- Top-level **`מרחבים`** item in `#nav-menu` → opens **Spaces Library** (cards showing icon, title, cached `recordCount`, `"חדש"` dot, `"מושהה"` pill, `lastExternalUpdate`, and **`+ מרחב חדש`** drawer).
- **Generic RTL Space Page:**
  - Header with icon, title, `"עודכן לאחרונה מ־[source]: [date]"`, **`+ הוסף פריט`**, and **`⋯` menu** (`השהה מרחב / המשך עדכונים`, `ערוך הגדרות מרחב`, `מחק מרחב` with confirmation dialog).
  - Paused banner when `isPaused: true`.
  - Top 2-line deterministic summary (driven by `summaryConfig`, zero guessed FX rates).
  - Spotlight sections (driven by `sections`, deduplicated across sections, null dates sorted last).
  - Status filter pills with counts.
  - Record cards with `"חדש מ־[source]"` + dismiss (`acknowledgeNew`), price-change banner with **`קבל מחיר חדש`** / **`השאר את שלי`** (`resolvePriceChange`), `chargedAfterCancel` / `cancellationDetected` banners, tap-to-change status, manual edit form, and **no hard delete button** when `noHardDelete: true`.
  - Strict XSS-safe rendering (`textContent` / escaped DOM only).

---

## 7. Acceptance Criteria & Automated Tests (`functions/src/__tests__/spacesPhase1.test.ts`)

1. **B1 Emulator Test:** Direct client writes to `family_shared/{familyId}/spaces/{spaceId}` and `users/{userId}/spaces/{spaceId}` are **denied** by Firestore rules.
2. **IDOR API Tests:** User B cannot read/update/pause/delete User A's Space; non-member cannot access `family_shared`; non-creator cannot delete `family_shared`.
3. **Schema & `updateSpace` Tests:** Concrete `SummaryConfigSchema`/`SpaceSectionDefSchema` validation; blocks removing a field/status in use without remap.
4. **`upsertRecord` Invariant Tests:** Exact return outcomes (`created | priceChanged | chargedAfterCancel | cancellationDetected | unchanged`); `seedKey` & normalized `name` matching; two subscriptions from one vendor stay separate; refunds/failed payments ignored; `10 USD` ≠ `10 ILS`; `resolvePriceChange('keep')` prevents re-flagging; `userEditedFields` protected except past `dueDate` replaced by newer receipt; paused Space skips writes; older receipt ignored.
5. **Lifecycle & Concurrency Tests:** Independent `isPaused` vs. `routine.enabled`; `deleteSpace` requires `confirm: true`, clears `routine.linkedSpaceId`, acquires sync lock, and writes tombstone for `subscriptions`.
6. Existing Chat, Documents, Connectors, Routines, and Settings remain intact.
