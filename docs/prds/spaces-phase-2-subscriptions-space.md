# PRD — Phase 2: First Space Instance — Subscription Tracker (`מעקב מינויים`) & Sync Pipeline

**Parent PRD:** [spaces-engine-prd.md](spaces-engine-prd.md)  
**Depends On:** [spaces-phase-1-engine-and-ui.md](spaces-phase-1-engine-and-ui.md)  
**Related PRD:** [sprint-deep-gmail-research.md](sprint-deep-gmail-research.md)  
**Status:** Review Fixes Applied · Ready for Final Sign-Off · **Date:** 2026-12-26

---

## 1. Goal

Deliver **`מעקב מינויים`** (`spaceId: 'subscriptions'`, `syncPipelineId: 'gmail_subscriptions'`) as the **first living Space instance** running purely on top of Phase 1's generic Spaces engine, paired with:
- A one-click **past-year Gmail scan** (Cloud Tasks job reusing Deep Gmail Research's 2-pass pattern).
- An **explicit opt-in** weekly Sunday Gmail sync routine + **daily zero-LLM date check** on stored records.
- **OAuth Testing-mode safety:** detects 7-day refresh token expiration and clearly prompts **`"התחבר מחדש ל־Gmail"`**.

---

## 2. Space Metadata Definition (`subscriptions`)

Provisioned lazily on first visit to **`מרחבים`** with **zero dummy records** — **unless** a delete tombstone exists (`users/{userId}/runtime/spaces_tombstones` contains `'subscriptions'`).
- **Explicit Recreate:** If the user deleted `מעקב מינויים`, it will **not** reappear automatically on visiting `מרחבים`. Instead, **`+ מרחב חדש`** offers a **"צור מחדש מעקב מינויים"** template option that clears the tombstone and creates a fresh Space.

### Configuration
- **`id`:** `'subscriptions'` (reserved private ID)
- **`title`:** `'מעקב מינויים'`
- **`icon`:** `'💳'`
- **`scope`:** `'private'`
- **`syncPipelineId`:** `'gmail_subscriptions'`
- **`noHardDelete`:** `true` (protects individual records; `cancelled` acts as delete)
- **`linkedRoutineId`:** `undefined` until the user **explicitly opts in** after the first scan (or toggles it on manually).

### Fields (Single Location — `name` & `unknownNote` live on the Record Envelope)
| `key` | Hebrew Label | Type | Role |
|---|---|---|---|
| `amount` | סכום | `currency` | `primaryAmount` |
| `currency` | מטבע | `select` (`ILS`, `USD`, `EUR`, `OTHER`) | `currency` |
| `cadence` | תדירות | `select` (`monthly`, `yearly`, `weekly`, `usage-based`) | `cadence` |
| `nextRenewalDate` | תאריך חידוש הבא | `date` | `dueDate` |
| `freeTrialEndDate` | סיום תקופת ניסיון | `date` | `secondaryDueDate` |
| `lastReceiptDate` | קבלה אחרונה | `date` | `receiptDate` |

### Statuses
| `key` | Hebrew Label | Color | Behavior |
|---|---|---|---|
| `active` | פעיל | `green` | Manual default. Included in monthly ₪ sum if monthly + `ILS`. |
| `check` | לבדיקה | `amber` | External/routine default. Shown in `החלטות קרובות`. |
| `keep_as_is` | להשאיר כמו שהוא | `blue` | User-confirmed keeper. Included in monthly ₪ sum if monthly + `ILS`. |
| `cancelled` | בוטל | `gray` | Archival (`isArchived: true`). Paid charge triggers `chargedAfterCancel`. |

---

## 3. Top 2-Line Summary & Spotlight Sections

### Top Summary (Deterministic Math, Precedence Prevents Double-Counting)
1. **Primary Line:** Sum of `amount` strictly for records with `status ∈ {'active', 'keep_as_is'}`, `cadence === 'monthly'`, `currency === 'ILS'`, and `amount != null`.
2. **Secondary Line:** Every non-included, non-`cancelled` record is counted in **exactly ONE** bucket using this strict precedence order:
   1. `status === 'check'` → **`בבחינה`**
   2. `cadence === 'usage-based'` → **`לפי שימוש`**
   3. `currency !== 'ILS'` → **`במט״ח`**
   4. `cadence === 'yearly'` → **`שנתיים`**
   5. `cadence === 'weekly'` → **`שבועיים`**
   *(Format: `+ X בבחינה / Y שנתיים / Z שבועיים / W במט״ח / V לפי שימוש — לא כלולים בסכום החודשי` — zero guessed FX rates.)*

### Spotlight Sections (Deduplicated; Past Dates Marked Stale)
1. **`החלטות קרובות`:** Records with `status === 'check'`, **or** `priceChanged === true`, **or** `chargedAfterCancel === true`, **or** `cancellationDetected === true`. Sorted by urgency (flags first → nearest upcoming date → `isNew` → null dates last).
2. **`חידושים קרובים`:** Records **not already shown above** with `status ∈ {'active', 'keep_as_is'}` and nearest of `(freeTrialEndDate, nextRenewalDate)` within **`14` days** (or past due, labeled **`"עבר התאריך — לבדיקה"`** — never auto-rolled forward).
   - **Past `nextRenewalDate` Rule:** A newer receipt may replace a past `nextRenewalDate` **even if the user previously edited it**.

---

## 4. Past-Year Gmail Scan (Cloud Tasks Job)

- **Availability:** Shown as the primary CTA in the empty state **and** remains accessible via a secondary `"סרוק Gmail מהשנה האחרונה"` action even after the user adds items manually. If a scan finishes with 0 findings, display **`"הסריקה הושלמה — לא נמצאו מינויים בשנה האחרונה"`** (do not reset to the identical empty prompt).
- **Permission Check First:** Checks `gmail.readonly` and valid token:
  - Missing/expired → shows **`"התחבר מחדש ל־Gmail"`** button linking to **חיבורים / הגדרות** (plus manual **`+ הוסף פריט`**).
- **Job Model (`spaces_scan_jobs/{jobId}`, Admin SDK only, 7-day TTL):**
  - Endpoint: `POST /assistant/api/spaces/:spaceId/scan` (acquires per-Space sync lock, returns `jobId`).
  - Status endpoint: `GET /assistant/api/spaces/:spaceId/scan/status`.
  - Worker: Cloud Tasks reusing Deep Gmail Research's **2-pass pagination** (`after:<1y> -in:spam -in:trash`, concurrency `6–8`, `429` exponential backoff, PDF cap `30` ≤ 2 MB, max `2,000` messages).
- **Chronological Grouping (B2 Fix):** Group all extracted receipts per `seedKey` and sort by `receiptDate` **ascending** before calling `upsertRecord`, ensuring an older receipt never becomes the stored amount. Ignore refunds and failed payments for pricing updates.
- **Evidence & Code-Level Redaction:** Every LLM payload is wrapped in `wrapUntrustedData("gmail", ...)`. Strip URLs (`stripAllUrls()`) and redact card numbers (Luhn/regex), Israeli IDs, phone numbers, and OTP codes **in code** before writing records or alerts. Store `lastSourceMessageId`, `lastSourceSender`, and `lastReceiptDate` on each record for transparency.

---

## 5. Linked Routine (`עדכון מעקב מינויים מה־Gmail`) & Daily Date Check

### Explicit Opt-In Provisioning
- Do **not** auto-create the routine or set `linkedRoutineId` on Space creation.
- After the first scan (or via a toggle in the Space menu for manual-only users), offer explicit opt-in: **`"הפעל עדכון אוטומטי שבועי מ־Gmail"`**.
- If the user is already at **`MAX_ROUTINES_PER_USER = 10`**, show a clear Hebrew message asking them to remove/free a slot in **הגדרות**.
- Add **`linkedSpaceId?: string`** to `RoutineDoc` in `schema.ts` in Phase 2.

### Two-Tier Cadence (Approved Option A)
1. **Weekly Sunday Gmail Fetch (`days: [0]`, morning `Asia/Jerusalem`):**
   - Exits immediately as `"skipped"` if `space.isPaused === true` or `linkedSpaceId` was cleared.
   - **Sync Watermark (B4 Fix):** Searches `after:<lastSuccessfulSyncAt>` (with 1-day overlap buffer for timezone safety). Advances `lastSuccessfulSyncAt` **only** after a complete, error-free run (never after terminal `429` or auth failure).
   - **OAuth Testing Mode / 7-Day Refresh Token Expiry:** Detects `invalid_grant` / revoked token, writes `space.lastSyncError = { code: 'gmail_reconnect_required', ... }`, sends **one** alert prompting **`"התחבר מחדש ל־Gmail"`**, and never treats failure as `"nothing new"`. On reconnect, next sync automatically catches up from `lastSuccessfulSyncAt`.
   - Applies grouped chronological findings strictly via `upsertRecord` (`created | priceChanged | chargedAfterCancel | cancellationDetected | unchanged`).
   - On terminal `429`: stop immediately, report partially, do **not** retry in the same run.
2. **Daily Zero-LLM Date Check (Pure TypeScript, `₪0.00`):**
   - Scans **all stored records** for upcoming yearly renewals, expiring free trials, and past-due dates — so a yearly renewal with no new email still alerts on time.
   - **UI Note (Honesty):** Display a brief note under the auto-sync toggle: *"תקופות ניסיון קצרות מאוד (פחות משבוע) שנפתחו והסתיימו בין שני ימי ראשון עלולות לא להיתפס."*

### Alert Rules & Deduplication (B3 Fix)
Every alert is keyed by **`(recordId, alertType, dueDateOrRef)`** stored in `users/{userId}/runtime/space_alerts` so the same renewal never alerts twice. Channels: **PWA Web Push** (`sendDefaultWebPush`) **+** **Chat unread badge/message**. If nothing qualifies → **complete silence**.

| Event / `alertType` | Triggers Alert When |
|---|---|
| `price_increase` | **Any** price increase (regardless of amount or cadence) |
| `charged_after_cancel` | Any paid charge on a `cancelled` subscription (keeps `status: 'cancelled'`, flags `chargedAfterCancel: true`) |
| `cancellation_detected` | Cancellation email detected (keeps `status`, flags `cancellationDetected: true`; cleared by user confirm/dismiss or later charge) |
| `trial_ending_soon` / `trial_converted` | Trial ending within 14 days OR first post-trial charge meeting currency threshold |
| `yearly_renewal_upcoming` | **Yearly renewals only** within 14 days meeting threshold: **`ILS 100+`**, **`USD 25+`**, **`EUR 25+`**, or **any `OTHER`** (no FX conversion) |
| *(Monthly renewals)* | **No alert** unless there is a price change (prevents a ₪150 subscription from alerting every month) |
| `gmail_reconnect_required` | Once per expiry event until Gmail is reconnected |

Each alert states: **service name, sender (when email-sourced), amount & currency, date, and what the user can do**.

---

## 6. Acceptance Criteria & Automated Tests (`functions/src/__tests__/subscriptionsSpace.test.ts`)

1. Empty state has zero dummy data, checks `gmail.readonly`, offers past-year scan, and stays accessible after manual adds.
2. Delete tombstone prevents lazy re-creation of `subscriptions`; template in `+ מרחב חדש` explicitly clears it and recreates.
3. Summary calculation verifies `weekly` bucket + strict single-bucket precedence (no double counting, zero FX conversion).
4. Chronological grouping prevents old receipts from becoming stored amount during a year scan.
5. Alert threshold tests: monthly ₪150 stays silent; yearly ₪100 / $25 / €25 / any `OTHER` alerts once; **any** price hike alerts; `chargedAfterCancel` and `cancellationDetected` alert once and clear properly; dedupe key prevents repeat alerts across runs.
6. `lastSuccessfulSyncAt` catches up after a missed week/failure and does not advance on terminal `429`.
7. `invalid_grant` (7-day Testing token expiry) sets `lastSyncError`, alerts once with `"התחבר מחדש ל־Gmail"`, and does not look like `"nothing new"`.
8. Prompt-injection email cannot change `status`, inject URLs, or leak PII (code-level redaction verified).
9. Explicit opt-in required before creating the routine or setting `linkedRoutineId`; shows clear error at `MAX_ROUTINES_PER_USER = 10`.
