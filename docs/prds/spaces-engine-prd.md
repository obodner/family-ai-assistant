# PRD: Generic "Spaces" Engine (`מרחבים`) & Subscription Tracker (`מעקב מינויים`)

**Status:** Review Fixes Applied · Ready for Final Sign-Off · **Date:** 2026-12-26  
**Parent Product:** TikTak AI Assistant (`mytiktak.com/assistant`)  
**Related PRDs:** [sprint-6-routines.md](sprint-6-routines.md), [sprint-deep-gmail-research.md](sprint-deep-gmail-research.md), [personal-assistant-prd.md](personal-assistant-prd.md)  
**Security Rules:** [../../.agent/rules/security-and-architecture.md](../../.agent/rules/security-and-architecture.md)

---

## 1. Vision & Spirit

> **A document is a snapshot of a moment; a Space is a living tool.**

Today, TikTak AI Assistant generates helpful chat replies and static Markdown documents (`📁 מסמכים`). **Spaces (`מרחבים`)** turns the assistant into a home for **living mini-apps** — persistent, interactive Hebrew RTL pages inside the user's personal library that stay quietly updated without forcing the user to dig through old messages or regenerate reports every week.

Examples of the spirit of Spaces:
- **Subscription Tracker (`מעקב מינויים`):** stays alive and quietly updated from Gmail receipts without overwriting user decisions.
- **Birthdays & Meetups:** updates as new meetups are scheduled, instead of recreating a static list.
- **Project Tracker (e.g., sewing a tobacco pouch):** measurements, materials checklist, progress notes, and what's left to do.
- **Shared Shopping List (`family_shared`), Monthly Budget, or Trip Planner.**

### Guiding Principles
1. **Generic Engine from Day One:** Build one reusable, schema-driven Spaces engine. `מעקב מינויים` is simply the *first instance* running on top of it via an explicit named sync pipeline (`syncPipelineId: 'gmail_subscriptions'`) — no dynamic React code generation and no per-Space `firestore.rules` changes.
2. **Strict 3-Part Separation:** Keep display/state, engine actions, and external updater routines completely independent.
3. **User Ownership of Choices:** External routines never overwrite a user's chosen `status`, never silently overwrite user-edited fields (except replacing a *past* `nextRenewalDate` when a newer receipt arrives), and never silently overwrite an amount/currency mismatch.
4. **Silence by Default:** Alerts happen *only* when something genuinely needs attention. If nothing is new — complete silence.
5. **Strict Security & Zero New Stack:** Reuse existing Firebase/Firestore, Express (`assistantApi`), Vertex AI, Cloud Tasks, `zod`, `wrapUntrustedData`, `stripAllUrls`, `logAction`, and Web Push infrastructure.

---

## 2. Strict Architectural Separation (3 Independent Parts)

```mermaid
flowchart LR
    subgraph External["External Sources (Read-Only)"]
        Gmail["Gmail (gmail.readonly)"]
        Cal["Calendar / Tasks"]
    end

    subgraph Routine["3. The Routine (Updater + Alerter)"]
        Sched["Weekly Fetch + Daily No-LLM Date Check"]
        LLM["Vertex AI + wrapUntrustedData"]
    end

    subgraph Engine["2. The Generic Engine (Backend + Rules)"]
        Actions["13 Published Space Actions (zod-validated)"]
        FS[("Firestore Wildcard\nusers/{uid}/spaces/{sid}/records/{rid}\nfamily_shared/{fid}/spaces/{sid}/records/{rid}")]
    end

    subgraph SpaceUI["1. The Space (Display + Persistent Store)"]
        PWA["Generic Hebrew RTL Renderer (PWA)"]
    end

    Gmail --> Sched
    Cal --> Sched
    Sched --> LLM
    LLM -->|"upsertRecord only"| Actions
    Actions --> FS
    PWA -->|"UI actions via assistantApi"| Actions
    Sched -.->|"Alert ONLY if needed\n(Push + Chat badge)"| PWA
```

1. **The Space (Display + Persistent Store only):** Never reads Gmail, never calls external APIs, and never sends alerts. It only renders records and lets the user filter, change statuses, resolve flags, add/edit items manually, pause/resume, and delete the Space.
2. **The Generic Engine (Data + 13 Published Actions):** A single schema-driven Firestore model with wildcard security rules, `zod`-validated backend actions, and one generic Hebrew RTL renderer in the PWA.
3. **The Routine (External Updater + Alerter):** An independent scheduled task under Settings that reads external sources (read-only), updates the Space **strictly via `upsertRecord`**, and alerts **only** when something needs attention.

---

## 3. Recommended Phased Implementation Plan (13 Actions Total)

| Phase | PRD | Deliverable | Actions Introduced |
|---|---|---|---|
| **Phase 1** | [spaces-phase-1-engine-and-ui.md](spaces-phase-1-engine-and-ui.md) | Generic data model, wildcard `firestore.rules` (with B1 exclusion fix), `zod` schemas (including `summaryConfig`, `sections`, field roles), `seedKey` recipe, **`מרחבים`** nav + Library grid + Generic RTL Space page, Pause & Delete lifecycle, emulator & IDOR tests. | **12 actions:** `listSpaces`, `createSpace`, `updateSpace`, `listRecords`, `setRecordStatus`, `acknowledgeNew`, `resolvePriceChange`, `addRecord`, `updateRecord`, `upsertRecord`, `setSpacePaused`, `deleteSpace`. |
| **Phase 2** | [spaces-phase-2-subscriptions-space.md](spaces-phase-2-subscriptions-space.md) | First instance **`מעקב מינויים`** (`syncPipelineId: 'gmail_subscriptions'`), 2-line deterministic summary, spotlight sections, Cloud Tasks past-year Gmail scan, OAuth 7-day expiry detection (`"התחבר מחדש ל־Gmail"`), explicit opt-in Sunday routine + daily no-LLM date check, `chargedAfterCancel` & `cancellationDetected` alerts, tombstone + explicit recreate. | Reuses Phase 1 actions; adds `linkedSpaceId` on `RoutineDoc`. |
| **Phase 3** | [spaces-phase-3-promote-routine-to-space.md](spaces-phase-3-promote-routine-to-space.md) | **`+ הוסף כמרחב`** on Settings routine cards, full structured extraction pipeline (designed upfront before Phase 1 completes), idempotent preview/confirm flow, disallowing personal Gmail → `family_shared`, and `family_shared` UI toggle. | **13th action:** `promoteRoutineToSpace`. |

---

## 4. Truth-Mode Codebase Findings (Verified Against Repository)

| Area | Verified Codebase Reality | Design Adjustment |
|---|---|---|
| **Auth model for API & Rules** | PWA uses `assistantApi` Express routes authenticated by `resolveSession` (`web_sessions/{sessionIdHash}`), not direct Firebase Client SDK Auth. | All Space mutations go through `assistantApi` (Admin SDK + `resolveSession`). API tests prove tenant isolation in runtime; wildcard `firestore.rules` provides defense-in-depth (`allow write: if false`). |
| **B1: Existing `family_shared` rule** | Current [../../firestore.rules](../../firestore.rules) lines 129–131 have `match /family_shared/{familyId}/{subcollection}/{docId} { allow read, write: if isFamilyMember(familyId); }`. That also matches `family_shared/{familyId}/spaces/{spaceId}` and grants direct client writes. | **Fix in Phase 1:** add `&& subcollection != 'spaces'` to that existing rule, add recursive `match /family_shared/{familyId}/spaces/{spaceId}/{document=**} { allow read: if isFamilyMember(familyId); allow write: if false; }`, and verify with Firestore emulator tests. |
| **Routine limits** | [../../functions/src/handlers/routines.ts](../../functions/src/handlers/routines.ts) sets `MAX_ROUTINES_PER_USER = 5`, and [../../functions/src/types/schema.ts](../../functions/src/types/schema.ts) caps `prompt` at `600` chars. | Raise `MAX_ROUTINES_PER_USER = 10` in Phase 2. Keep linked Space routine prompts concise (≤ 600 chars) while executing sync logic in backend code. |
| **Prompt-injection helper** | [../../functions/src/utils/promptSafety.ts](../../functions/src/utils/promptSafety.ts) already provides `wrapUntrustedData(source, data)` and `stripAllUrls()`. | Reuse both directly — do not re-implement XML escaping or URL stripping. |
| **Push & Chat alerts** | [../../functions/src/handlers/assistantPortal.ts](../../functions/src/handlers/assistantPortal.ts) already exports `sendDefaultWebPush`, and `public/index.html` already has `#tab-chat-badge` / `#nav-menu-badge`. | Reuse existing Web Push subscription storage and unread badge mechanism. |

---

## 5. OAuth Testing Mode & Public-Launch Blockers

> **Important:** The Google OAuth app currently stays in **Testing** mode. Do **not** publish it or submit it for verification during development.

- **Testing Mode Behavior (Active During Development):**
  - Only listed test users can connect Google accounts.
  - Refresh tokens expire after **7 days**. Phase 2 **must** detect `invalid_grant` / revoked tokens, surface a clear **`"התחבר מחדש ל־Gmail"`** banner (never treating it as `"nothing new"`), and resume syncing from `lastSuccessfulSyncAt` after reconnection.
- **Public-Launch Blockers Only (Do NOT Block Development):**
  1. Publishing the OAuth consent screen out of Testing mode.
  2. Confirming Google **restricted-scope verification** covers weekly scheduled background AI processing of `gmail.readonly` in Cloud Console.
  3. Completing the required Google **security assessment** for restricted-scope data stored or processed on servers (check whether Deep Gmail Research is already covered).

---

## 6. Data Lifecycle & Release Plan

### Data Lifecycle
- **Account Deletion:** Deletes `users/{userId}/spaces/{spaceId}` and all `records` subcollections, removes user's `linkedSpaceId` routines, and leaves `family_shared` Spaces owned by the family intact (removing the deleted user from `memberIds` and pausing any routine they owned).
- **Gmail Disconnect / Token Expiry:** **Never** deletes Space records or manual edits. Freezes Gmail sync, keeps `lastSuccessfulSyncAt`, and shows `"התחבר מחדש ל־Gmail"`.
- **Retention:** Active Space records persist indefinitely until the user deletes the Space. Scan job docs (`spaces_scan_jobs`) expire via 7-day TTL.

### Release Metrics, Cost & Rollback
- **Feature Flag:** Optional server/config flag `spacesEnabled` (default `true` for test users) allowing instant UI/route rollback without data loss.
- **Cost & Latency Budget:**
  - Generic Space CRUD: `< 300ms` p95, negligible Firestore cost.
  - Weekly Sunday Gmail sync: `~₪0.01–₪0.05` / user / run (only fetches since `lastSuccessfulSyncAt`).
  - Daily stored-record date check: **zero LLM calls** (`₪0.00`).
  - Initial 1-year Gmail scan: `≤ ₪0.27` worst case (reusing Deep Gmail Research 2-pass caps, `< 2 min` for 2,000 emails).
- **Rollback:** Disable `spacesEnabled` and pause linked routines; existing documents remain untouched and safe.
- **Success Metrics:** Zero IDOR or client-write rule failures; zero duplicate alerts per `(recordId, alertType, dueDate)`; zero silent token-expiry misses; zero false overwrites of user `status` or user-edited fields.

---

## 7. Confirmed Design Decisions

1. **Backend-only writes:** All mutations go strictly through `assistantApi` (`resolveSession` + `zod` + Admin SDK); `firestore.rules` enforces read isolation and `allow write: if false`.
2. **Routine cap:** Raise `MAX_ROUTINES_PER_USER` from `5` to **`10`**.
3. **`family_shared` phasing:** Schema + wildcard rules + B1 fix ship in **Phase 1**; UI toggle ships in **Phase 3**.
4. **Initial past-year Gmail scan:** Reuse Deep Gmail Research **2-pass pagination** pattern (`gmail.readonly`, concurrency `6–8`, `429` backoff, PDF fallback) writing via `upsertRecord`.
5. **Icons & status colors:** Curated safe allowlist of Hebrew-friendly emoji icons and color tokens (`green`, `amber`, `red`, `blue`, `gray`).
6. **Space Lifecycle (Pause & Delete):** `setSpacePaused` keeps `isPaused` **independent** of `routine.enabled` (resuming a Space never silently re-enables a manually disabled routine). `deleteSpace` requires explicit confirmation, deletes recursively, and clears `linkedSpaceId` on the routine. `noHardDelete: true` protects **individual records**, not deleting the entire Space.
7. **Alert Cadence & Thresholds:** Weekly Sunday Gmail fetch + **daily zero-LLM date check** on stored records; `ILS 100+`, `USD 25+`, `EUR 25+`, always alert for `OTHER` (applied to yearly renewals & trial conversions only; monthly alerts only on price changes; any price increase alerts).
8. **Cancellation Detection:** Keep `status`, set `cancellationDetected: true`, banner & alert once, cleared by user confirm/dismiss or later charge.
9. **Routine Provisioning:** Explicit opt-in after first scan (with toggle for manual-only users); `linkedRoutineId` stays empty until opted in.
10. **Past `nextRenewalDate`:** Mark stale (`"עבר התאריך — לבדיקה"`), never auto-roll forward; a newer receipt may replace it even if user-edited once the date has passed.
11. **Shared Space Privacy:** Personal Gmail routine → `family_shared` Space is **strictly disallowed** (no opt-in variant for now).
