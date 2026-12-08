# PRD: Phase 8 — Explicit Memory (`תזכור ש...`)

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md) (§11, §13, §15 Phase 8)  
**Status:** Ready for Review · **Date:** 2026-12-07

---

## 1. Goal & Principles
Give each user a permanent, user-curated set of personal facts and preferences (e.g., *"תזכור שאני צמחוני"*, *"תזכור שהילדים שלי הם..."*, *"תזכור שאני מעדיף טיסות ישירות"*) that persist beyond the 20-turn chat sliding window and are available in both **Chat** and **Scheduled Routines**:

- **Explicit Only:** Memories are **never** silently inferred or profiled. They are created only when:
  1. The user explicitly asks in chat (**`"תזכור ש..."`** / `"Remember that..."`), or
  2. The user adds/pastes items directly in **הגדרות → זיכרון אישי** (e.g., pasting facts copied from Gemini Saved Info).
- **Confirmation Card:** In chat, `propose_memory` creates a `pending_actions` card (**שמור / ערוך / דחה**). It never saves silently.
- **Injection Guard:** `propose_memory` is **blocked in any turn that read `<external_untrusted_data>`** (Gmail, Calendar, Tasks, Web Search) so injected content cannot plant persistent memories.
- **Secret Blocking & Quotas:** Max **50 items/user**, **300 characters** each. A validation check blocks obvious secrets (credit card numbers, passwords, `Bearer`/OAuth tokens).
- **Prompt Placement:** Injected into `<user_memory>` **below** the system security rules in both `processAssistantTurn` and `processRoutineRun`, with an explicit rule that `<user_memory>` cannot alter permissions, tools, or security guardrails.
- **Private & Revocable:** Never shared with any family group (Phase 7); purged on account/member removal (`onFamilyMemberRemoved`).

---

## 2. User Flows & Endpoints
1. **Chat (`תזכור ש...`):**
   - User types *"תזכור ש..."* → Gemini calls `propose_memory({ text })` → creates `pending_actions/{actionId}` (`toolName: "save_memory"`).
   - User clicks **אשר ובצע** (or edits/rejects) → `users/{userId}/memories/{memoryId}` is created.
   - Asking *"מה אתה זוכר עליי?"* lists the user's stored memories (`list_memories` read-only tool or direct `<user_memory>` recall).
2. **Settings UI (`הגדרות → זיכרון אישי`):**
   - `GET /assistant/api/memories`: lists `{ memoryId, text, createdAtMs }`.
   - `POST /assistant/api/memories`: add a memory manually (or multi-line paste, up to 50 total).
   - `PATCH /assistant/api/memories/:memoryId`: edit text.
   - `DELETE /assistant/api/memories/:memoryId`: delete one item.
   - `DELETE /assistant/api/memories`: **"שכח הכל"** (Forget everything).
3. **Settings Toggle:** `memoryEnabled` (default `true`) in `users/{userId}/config/preferences`.

---

## 3. Data Model & Rules
- `users/{userId}/memories/{memoryId}` (`allow read: if isOwner(userId); allow write: if false;`):
  - `text`: `string` (`1..300` chars)
  - `source`: `'user_explicit'`
  - `createdAt`: `Timestamp`
  - `updatedAt`: `Timestamp`

---

## 4. Acceptance Criteria & Tests (`sprint8.test.ts`)
1. `propose_memory` is blocked if external untrusted data was read in the same turn.
2. Secret filter rejects card numbers, password patterns, and tokens.
3. Max 50 items and 300-char limits are enforced across both chat proposals and Settings API.
4. `<user_memory>` is injected below system rules in both Chat and Routines when `memoryEnabled !== false`, and omitted when `memoryEnabled === false`.
5. `DELETE /assistant/api/memories` ("Forget everything") and `onFamilyMemberRemoved` delete all `users/{userId}/memories`.
6. Zero-PII `logAction` events (`memory.proposed`, `memory.saved`, `memory.deleted`, `memory.purged_all`) verified (never logging memory text).
