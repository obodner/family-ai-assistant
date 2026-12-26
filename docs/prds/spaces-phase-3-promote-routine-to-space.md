# PRD — Phase 3: "+ הוסף כמרחב" (Promote Routine to Space), Extraction Pipeline & Family-Shared UI

**Parent PRD:** [spaces-engine-prd.md](spaces-engine-prd.md)  
**Depends On:** [spaces-phase-1-engine-and-ui.md](spaces-phase-1-engine-and-ui.md), [spaces-phase-2-subscriptions-space.md](spaces-phase-2-subscriptions-space.md)  
**Status:** Review Fixes Applied (Extraction Pipeline Designed) · **Date:** 2026-12-26

---

## 1. Goal

Turn any **structured, list-oriented** routine in **הגדרות (Settings)** into a living Space with **`+ הוסף כמרחב`** (Action **#13: `promoteRoutineToSpace`**), and expose the day-one `family_shared` Space toggle in the PWA UI.

---

## 2. Action #13: `promoteRoutineToSpace` (Idempotent 2-Step Flow)

### Step A — Preview (`POST /assistant/api/routines/:routineId/promote/preview`)
1. Verify session & ownership of `users/{userId}/routines/{routineId}`.
2. If `routine.linkedSpaceId` already exists, return `{ alreadyLinked: true, spaceId }` (no duplicate creation).
3. Run suitability check + Vertex AI schema proposal (`gemini-3.8-flash`, zero tools, strict JSON) on sanitized `title`, `prompt`, and `allowedSources` (`sanitizeXmlVar`).
4. Validate output with `SpaceMetaSchema` (`zod`). If unsuitable (see Section 3 below), return a clear Hebrew explanation why this routine fits better as a chat summary/document instead of a Space.
5. Return the preview JSON (no Firestore write yet).

### Step B — Confirm & Link (`POST /assistant/api/routines/:routineId/promote/confirm`)
1. Acquire a short **transaction lock** on `users/{userId}/routines/{routineId}` so **double-tapping Confirm** never creates two Spaces (returns existing `linkedSpaceId` if already promoted).
2. Re-validate user-confirmed `SpaceMeta` with `SpaceMetaSchema`. Force `scope: 'private'` if the routine uses `gmail` (see Section 5 privacy rule).
3. Create the Space via Phase 1's `createSpace` (with server-generated unique ID) and set `linkedRoutineId = routineId`.
4. Atomically update `users/{userId}/routines/{routineId}` with `linkedSpaceId = space.id`.
5. Emit zero-PII `logAction("space.promoted_from_routine", { userId, routineId, spaceId })`.

---

## 3. Generic Structured Extraction Pipeline (B6 Design)

When a routine with `linkedSpaceId` runs, it executes a **deterministic 4-stage pipeline** rather than free-text generation:

1. **Fetch & Wrap (Read-Only):** Execute the routine's allowed read-only tools (`gmail`, `calendar`, `tasks`, `web_search`). Wrap every external result in `wrapUntrustedData(source, data)`.
2. **Structured Extraction Prompt (Zero Tools):**
   - Pass into Vertex AI:
     - The Space's exact JSON schema (`fields` with keys/types/options, `statuses`, `roles`).
     - Existing records snapshot (`[{ seedKey, name, status, fields }]`) so the model knows what exists.
     - Untrusted external payload wrapped in `<external_untrusted_data>`.
   - System instruction strictly requires JSON array output:
     `{ items: [{ seedKey, name, statusHint?, fields, sourceMessageId?, attentionReason? }] }`
   - Forbid inventing facts, copying PII/URLs, or emitting instructions.
3. **Per-Space Dynamic `zod` Validation + Redaction:**
   - Dynamically build a `zod` object schema from `space.fields` (matching each field's `type` and `options`).
   - Run `normalizeEntityName` + `seedKey` recipe (`<normalizedEntity>::<qualifierOrDefault>`).
   - Strip URLs (`stripAllUrls()`) and redact phone/ID/card/OTP strings **in code**.
   - Drop invalid individual items (log count only, zero PII) instead of crashing the whole run.
4. **Upsert & Alert Policy (Generic Spaces):**
   - Call `upsertRecord` for every validated item (preserves user `status` and `userEditedFields`).
   - **What "requires attention" means for a generic Space:** any item whose `upsertRecord` outcome is `'created'`, `'priceChanged'`, `'chargedAfterCancel'`, or `'cancellationDetected'`. If all outcomes are `'unchanged'` → **silence**.
   - **Does the routine still post its full text summary to Chat?** **No** — once linked to a Space, the Space is the home of the data; Chat receives only a **concise 1–3 line alert** when items require attention (with a direct link to open the Space).

### Suitability Examples (Passing vs. Failing)
- **✅ Passing Example — "Weekly school & kids activities tracker":** Extracts recurring events/items with stable `seedKey` (`chug_soccer::thursday`), structured fields (`date`, `time`, `location`, `notes`), and statuses (`upcoming`, `confirmed`, `cancelled`).
- **❌ Failing Example — "Daily AI news digest":** Free-form changing headlines with no persistent entity lifecycle or user-owned status. Preview rejects promotion with a clear Hebrew message: *"שגרה זו מתאימה יותר כסיכום בצ׳אט או מסמך, ולא כמרחב מעקב חי."*

---

## 4. UI & UX (`הגדרות` & `מרחבים`)

- Unlinked suitable routine card in **הגדרות** → **`+ הוסף כמרחב`** button → opens Hebrew RTL confirmation preview card (editable title, icon, description, field list, status pills, optional summary metric) → **`צור מרחב`** / **`ביטול`**.
- Linked routine card → **`פתח מרחב`** link jumping directly to that Space.
- **Deleting a routine from Settings:** clears `space.linkedRoutineId = null` so the Space never keeps a dead link.
- **Deleting a Space:** clears `routine.linkedSpaceId = null` (even when the routine is paused by default) so Settings never shows a dead **`פתח מרחב`**.

---

## 5. `family_shared` UI & Privacy Guardrail

Exposed only when the user belongs to a `familyId` in `families/{familyId}`:
- Toggle in **`+ מרחב חדש`**: **`פרטי`** vs. **`משותף למשפחה`**.
- Subtle **`"משפחתי"`** badge on shared Space cards in the Library.
- **Strict Privacy Rule (No Opt-In Variant):** Linking a **personal Gmail routine** to a **`family_shared`** Space is **strictly disallowed** by backend validation (prevents leaking private email-derived data to family members).
- Membership & leave behavior: `isNew` / `acknowledgeNew` remain per-Space (shared) in MVP; if the routine owner leaves the family, their linked routine is paused and detached (`linkedRoutineId = null`).

---

## 6. Acceptance Criteria & Automated Tests (`functions/src/__tests__/spacesPhase3.test.ts`)

1. Unlinked routines show **`+ הוסף כמרחב`**; linked routines show **`פתח מרחב`**.
2. Suitable routine generates a valid RTL preview; unsuitable routine (e.g., news digest) is rejected cleanly with a Hebrew explanation.
3. Double-tapping Confirm is **idempotent** — creates exactly one Space.
4. Dynamic per-Space `zod` validation rejects malformed fields and strips URLs/PII in code.
5. Backend blocks linking any routine with `allowedSources` containing `'gmail'` to a `family_shared` Space.
6. Deleting a routine clears `space.linkedRoutineId`; deleting a Space clears `routine.linkedSpaceId`.
7. IDOR tests: cannot preview/confirm promotion of another user's routine; non-members cannot access `family_shared`.
