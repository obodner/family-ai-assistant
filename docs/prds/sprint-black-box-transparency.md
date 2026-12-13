# PRD: "הקופסה השחורה" (The Black Box) — Verifiable AI Transparency & Provenance

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Related PRDs:** [sprint-2-vertex-ai-tools.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-2-vertex-ai-tools.md), [sprint-3-confirmed-actions.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-3-confirmed-actions.md)  
**Status:** Draft — Ready for Approval · **Date:** 2026-12-13

---

## 1. Problem & Goal

**TikTak AI Assistant** already enforces strong backend security controls: `<external_untrusted_data>` isolation, `readExternalData` write downgrades, and `pending_actions` human confirmation cards. However, to the user in the PWA chat, these defenses are invisible.

**Goal:** Build **"הקופסה השחורה" (The Black Box)** so users can **see and verify** what the system actually did, which external sources entered the turn, where each proposed field came from, what data left the system, and which services were *not* accessed.

### Guiding Principle: Facts vs. Explanations
Mixing deterministic system facts with LLM rationalizations creates a false sense of security. The UI and data model strictly separate the two:
- **עובדות · נרשמו על ידי המערכת (Code Facts):** Recorded deterministically by backend TypeScript code (tools invoked, query parameters/date ranges, item counts, external sources read, `pending_actions` created, outbound payloads, and disabled permissions). **Trusted.**
- **הסבר · נכתב על ידי המודל, לא הוכחה (Model Explanation):** Natural-language reasoning (e.g., *"בחרתי ב-17:00 כי זו השעה שמופיעה באישור התור"*). Explicitly labeled as an unverified model explanation, never presented as proof.

---

## 2. User Flow (`✨ צ׳אט` & `⚙️ הגדרות`)

1. **Compact Source Pills Below Assistant Reply (`✨ צ׳אט`):**
   - Every assistant turn displays a subtle, compact bar beneath the message bubble: e.g., **`נעזרתי ב: [✉️ מייל אחד] [📅 יומן]`** (or *"לא נעזרתי במקורות חיצוניים"*).
   - Zero clutter by default: full details remain collapsed until the user taps a pill or the **"איך הגעתי לזה"** toggle.
2. **Confirmation Card with Per-Field Provenance & Live Source Preview:**
   - When a `pending_actions` card is created (e.g., `create_event`, `create_task`, `add_expense_receipt`), the card displays:
     - **External-Content Radar Badge (when `readExternalData === true`):** **`⚠️ נוצר אחרי קריאת תוכן חיצוני`** (prominent amber badge).
     - **Per-Field Source Tags:** Code-assigned provenance per field (e.g., `כותרת` → `✉️ מהמייל`, `מועד` → `✉️ מהמייל`, `יומן` → `⚙️ מההגדרות שלך`). Fields derived from external content are subtly highlighted.
     - **Live Source Line & Preview (`[הצג מייל ↗]`):** Clicking **הצג מייל** (or **הצג אירוע / קובץ**) fetches the live subject, sender, and snippet/metadata on demand from Google using the user's own KMS-decrypted OAuth token—without storing email bodies/subjects in Firestore traces.
3. **"איך הגעתי לזה" (Black Box Timeline Drawer):**
   - Tapping the source pills opens an expandable card split into two clearly labeled sections:
     1. **`עובדות · נרשמו על ידי המערכת`:**
        - Chronological steps (e.g., `🔍 חיפוש במייל: "תור", 5 ימים אחרונים. נמצאו 2 הודעות.`, `✉️ נקרא מייל אחד (תוכן חיצוני, מבודד מהוראות).`, `📅 נבדק היומן ל-15/12. אין התנגשויות.`, `📝 נוצרה הצעה אחת, והיא ממתינה לאישור. שום דבר לא נכתב ליומן.`).
        - **Injection Radar Alert (when triggered):** Red alert banner if suspicious instruction-like text was detected in external data (`🛡️ במייל נמצא משפט שמנסה לתת לי הוראות ("..."). התעלמתי ממנו.`). When nothing suspicious was detected, phrasing strictly states **"לא זוהה תוכן חשוד"** (never *"בטוח"*).
        - **Outbound Log (`יומן יציאות`):** Lists any payload that left the user's private context (e.g., the exact `web_search` query or `propose_research_job` brief sent externally).
        - **Negative Transparency (`שקיפות שלילית`):** Lists enabled/disabled services at turn time that were *not* accessed (e.g., `👁️‍🗨️ לא ניגשתי ל: דרייב (כבוי), משימות (כבוי)`).
     2. **`הסבר · נכתב על ידי המודל, לא הוכחה`:**
        - Optional short model explanation rendered in a visually distinct muted box.
4. **Controls & Retention (`⚙️ הגדרות`):**
   - Controlled by the user's existing `chatRetentionDays` setting (`0` / `7` / `30` / `90` days) in `users/{userId}/config/preferences`.
   - Clearing chat history (`DELETE /assistant/api/chat`) or disconnecting Google (`POST /assistant/api/oauth/disconnect`) immediately purges all user traces.

---

## 3. Technical Architecture & Data Model

### A. Firestore Trace Storage (`users/{userId}/traces/{turnId}`)
- **Security Rules (`firestore.rules`):** `allow read: if isOwner(userId); allow write: if false;` (or Admin SDK only via `GET /assistant/api/traces/:turnId`, keeping `users/{userId}/traces/{turnId}` strictly owner-scoped and never exposed to `family_shared`).
- **Stored Fields (Metadata Only — Zero External Content):**
  - `turnId`, `messageId`, `createdAt`, `expiresAt` (matching `chatRetentionDays`)
  - `permissionSnapshot`: `{ gmailLevel, calendarLevel, tasksLevel, driveLevel, familySharedEnabled }`
  - `sources`: array of deterministic source handles assigned by tool code:
    - `{ sourceId: "m1", kind: "gmail_thread", externalId: threadId, count?: number }`
    - `{ sourceId: "e1", kind: "calendar_window", timeMin, timeMax, count }`
    - `{ sourceId: "d1", kind: "drive_file", externalId: fileId }`
    - `{ sourceId: "w1", kind: "web_search", query }`
  - `steps`: ordered array of deterministic `TraceStep` facts (`kind`, `labelHe`, `sourceIds`, `timestampMs`)
  - `outboundEvents`: array of `{ target: "web_search" | "deep_research", payloadPreview }`
  - `securityFlags`: `{ readExternalData: boolean, suspiciousContentDetected: boolean, suspiciousSnippet?: string }`
  - `proposedActions`: array of `{ actionId, toolName, fieldProvenance: Record<string, { sourceId?: string, origin: "external_email" | "external_drive" | "user_settings" | "user_prompt" }> }`
  - `modelExplanation?: string`
  - *(Phase 3 optional)* `prevTraceHash` + `traceHash` (SHA-256 hash chain for tamper-evidence of older records).
- **Separation from Cloud Logging:** Cloud Logging (`logAction`) remains strictly zero-PII (opaque `userId`, tool names, counts only). Traces are user-owned product data in Firestore with TTL/purge parity with chat history.

### B. Deterministic Source Attribution & Live Preview API
- **Code-Assigned Provenance:** Every tool result in `workspaceTools.ts` is tagged with a turn-scoped `sourceId` (`m1`, `e1`, `d1`, `w1`). When `createPendingAction` is called after an external read, backend code maps fields to their `sourceId` / `origin` deterministically (never trusting the LLM alone for field provenance).
- **Live Preview Endpoint (`GET /assistant/api/traces/:turnId/source/:sourceId`):**
  - Verifies session cookie (`resolveSession`), checks `trace.userId === session.userId`, verifies `sourceId` exists in `trace.sources`, decrypts the user's own OAuth token via KMS, and fetches live metadata (e.g., Gmail `From`, `Subject`, `Date`, `snippet` wrapped safely for UI display). Nothing is persisted to Firestore.

---

## 4. Phased Implementation Plan

| Phase | Scope | Key Deliverables |
|---|---|---|
| **Phase 1: Core Black Box** | Trace recording, Source Pills, External-Content Radar Badge, Negative Transparency | `users/{userId}/traces/{turnId}` schema & rules; `TraceRecorder` in `chat.ts` & `workspaceTools.ts`; Source Pills + `"איך הגעתי לזה"` timeline + `⚠️ נוצר אחרי קריאת תוכן חיצוני` badge on confirmation cards. |
| **Phase 2: Live Provenance & Outbound Log** | Per-field provenance, live source preview, outbound log | Code-assigned `fieldProvenance` on `pending_actions`; `GET /assistant/api/traces/:turnId/source/:sourceId` live Gmail/Drive preview (`הצג מייל ↗`); `יומן יציאות` section for `web_search` / `propose_research_job`. |
| **Phase 3: Advanced Verification** | Prose citations, isolated injection classifier, weekly report, hash chain | Validated inline prose citations (rejecting unknown `sourceId`s, labeled as estimated); separate tool-less `gemini-3.8-flash` injection detector; optional weekly transparency digest; SHA-256 `prevTraceHash` chain. |

---

## 5. Family Space Impact

- **Strictly Private (`users/{userId}/traces/{turnId}`):** Traces, source IDs, and outbound queries are scoped exclusively to `userId` and are **never** shared with `family_shared/{familyId}` or visible to other family members.

---

## 6. Abuse & Privacy Cases

| Threat Scenario | Required Mitigation |
|---|---|
| **Private Metadata Leakage via IDs** (e.g., Gmail `threadId` / Calendar `eventId` retained indefinitely) | Store traces under `users/{userId}/traces/{turnId}` with `expiresAt` synced to `chatRetentionDays`; delete immediately on `DELETE /assistant/api/chat` or `POST /assistant/api/oauth/disconnect`. |
| **IDOR on Live Source Preview** | `GET /assistant/api/traces/:turnId/source/:sourceId` resolves `userId` strictly from the verified `HttpOnly` session cookie, verifies `trace` ownership, and verifies `sourceId` belongs to that trace before calling Google APIs with `userId`'s own KMS-decrypted token. |
| **Prompt Injection Spoofing "Facts" vs. "Explanation"** | Code-generated `steps` and `securityFlags` are constructed exclusively by TypeScript tool wrappers; the LLM can only populate the clearly labeled `modelExplanation` field, rendered separately under `"הסבר · נכתב על ידי המודל, לא הוכחה"`. |
| **False Sense of Security** | Never display `"בטוח"` ("Safe"). When no injection is flagged, display `"לא זוהה תוכן חשוד"` ("No suspicious content detected"). |
| **XSS via Live Gmail Subject / Sender** | Render all fetched `From`, `Subject`, and `snippet` strings strictly via `textContent` (never `innerHTML`) in the PWA. |
| **PII in Cloud Logging** | `logAction` continues to log only opaque `userId`, `turnId`, `sourceCount`, and `readExternalData`—never trace contents, queries, or external IDs. |

---

## 7. Success Metrics & Open Questions

### Metrics
- **Source Inspection Rate:** % of `pending_actions` approvals where the user tapped **הצג מייל / מקור** before confirming.
- **External-Content Rejection Lift:** Rejection rate of `pending_actions` tagged `⚠️ נוצר אחרי קריאת תוכן חיצוני` compared to untagged proposals (verifying the radar helps users catch unwanted/injected proposals).

### Open Questions for Approval
1. **Default Trace Retention & Detail Level:** Sync trace TTL with `chatRetentionDays` (7/30/90 days, default 90) and keep details collapsed behind Source Pills by default?
2. **Sender & Subject on Card vs. On-Click:** Show `"מקור: מייל מ..., נושא ..."` directly on the confirmation card (fetched live when rendering open `pending_actions`), or only after clicking **הצג מקור**? *(Showing it on the card for open `pending_actions` as in your mockup is super helpful and requires zero Firestore storage!)*
3. **Prose Citations in v1:** Confirm deferring inline prose citations to **Phase 3** (and shipping Phases 1 + 2 first).
