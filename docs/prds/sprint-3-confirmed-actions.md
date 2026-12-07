# PRD: Phase 3 — Permission Levels, Incremental Consent & Confirmed Google Actions

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md) (§5, §6, §15 Phase 3)  
**Status:** Approved for implementation · **Date:** 2026-12-06

---

## 1. Goal
Build the foundation for **confirmed write actions** on Google Calendar and Google Tasks while preserving strict server-side enforcement and prompt-injection isolation:
1. Upgrade `users/{userId}/config/preferences` to support per-service permission levels (`off` | `read` | `act`) for Calendar and Tasks (keeping Gmail strictly `off` | `read`), and default `familySharedEnabled` to `false` (with migration for existing docs).
2. Support **incremental OAuth consent** (`include_granted_scopes: true`) when upgrading a service from `read` → `act`, while validating `grantedScopes ⊆ allowlist(enabledCapabilities)` and offering a **"Reduce Google permissions"** revoke-and-reconnect flow when downgrading.
3. Implement **Allowed by you vs. Granted by Google** visibility in the PWA Settings UI.
4. Implement the `pending_actions/{actionId}` proposal & approval architecture (`propose_create_task`, `propose_complete_task`, `propose_create_event`, `propose_update_event`) with inline **Approve / Edit / Reject** cards in the PWA chat.
5. **In-PWA Login Page:** Add the **Google Sign-In** button (Google Identity Services) to `#unauth-card` calling `POST /assistant/auth/google` (against pre-approved `expectedEmail`), alongside `#token=` fallback, so invited family members can sign in directly inside the installed iOS/Android PWA.

---

## 2. Baseline Verification (Sprints 0–2)
Already implemented and live:
- Rolling 30-day `__session` cookie (`lastAuthAt` + 10m step-up re-auth on disconnect/logout-all).
- `POST/GET /assistant/api/chat`, `POST /assistant/api/push/subscribe`, `processAssistantTurnTask` (`eu`, `gemini-4-hydrogen`).
- `web_search` (`googleSearch` isolated sub-call) + `stripAllUrls()` + `wrapUntrustedData()`.
- **Phase 3 Addition:** In-PWA Google Sign-In UI (`GET /assistant/api/auth/config` + GSI button → `POST /assistant/auth/google`), CSP updated to allow `accounts.google.com/gsi/client` if using GSI script (or OAuth-based login redirect), and `familySharedEnabled` migrated to default `false`.

---

## 3. Permission Levels & Incremental Consent

### 3.1 Scopes Allowlist Update
| Capability | Level | Required / Allowed Scope |
| :--- | :--- | :--- |
| Identity | always | `openid`, `userinfo.email`, `userinfo.profile` |
| Gmail | `off` / `read` | `https://www.googleapis.com/auth/gmail.readonly` |
| Calendar | `off` / `read` / `act` | `read`: `calendar.readonly` · `act`: `calendar.events` (narrowest write scope; no calendar ACL/settings) |
| Tasks | `off` / `read` / `act` | `read`: `tasks.readonly` · `act`: `tasks` |

### 3.2 Preferences Schema (`users/{userId}/config/preferences`)
- Add `gmailLevel: 'off' | 'read'`, `calendarLevel: 'off' | 'read' | 'act'`, `tasksLevel: 'off' | 'read' | 'act'`.
- Keep `gmailEnabled`, `calendarEnabled`, `tasksEnabled` synchronized for backwards compatibility during migration.
- Change `familySharedEnabled` default to `false` (and migrate existing user docs where `familySharedEnabled === true` unless explicitly re-enabled in Phase 7).

### 3.3 Incremental OAuth Flow (`GET /assistant/oauth/start?upgrade=calendar_act|tasks_act`)
1. When user selects **Read + act** for Calendar or Tasks, UI triggers incremental OAuth consent with `include_granted_scopes: true` requesting the added scope.
2. Callback validates PKCE, single-use `state` bound to `sessionIdHash`, `id_token` `sub`, and verifies every granted scope is in the allowlist for the user's enabled capabilities. Any unexpected scope triggers immediate Google revocation and `403`.
3. **Downgrade:** Setting `act` → `read` or `off` blocks write tools immediately in both `getBoundTools` and `executeWorkspaceTool`. Settings UI shows **Allowed by you** vs **Granted by Google** and provides a **"Reduce Google permissions"** button (revokes current token and starts fresh read-only consent).

---

## 4. Pending Actions & Confirmed Writes

### 4.1 Proposal Tools (`propose_*`)
| Tool | Requires | Constraint |
| :--- | :--- | :--- |
| `propose_create_task` | `tasksLevel === 'act'` + `tasks` scope | `@default` list only; `title` (max 200), optional `notes` (max 500), optional `dueIso` |
| `propose_complete_task` | `tasksLevel === 'act'` + `tasks` scope | `@default` list only; `taskId` |
| `propose_create_event` | `calendarLevel === 'act'` + `calendar.events` scope | `primary` calendar only; **no attendees/guests**; `title`, `startIso`, `endIso`, optional `location` |
| `propose_update_event` | `calendarLevel === 'act'` + `calendar.events` scope | `primary` calendar only; `eventId`, optional `title`/`startIso`/`endIso`/`location`; **no attendees/guests** |

### 4.2 `pending_actions/{actionId}` Document (Admin SDK ONLY)
- `userId`: `string`
- `toolName`: `'create_task' | 'complete_task' | 'create_event' | 'update_event'`
- `payload`: validated `zod` object (exact fields shown on the card)
- `payloadHash`: `string` (SHA-256 of canonical JSON payload)
- `status`: `'pending' | 'approved' | 'executed' | 'rejected' | 'expired'`
- `executionKey`: `string` (idempotency key)
- `createdAt`, `expiresAt` (`now + 15 minutes`), `executedAt?`

### 4.3 Execution & Approval Endpoints
- `GET /assistant/api/chat` returns `{ messages, pendingActions }` (open `pending` actions with `expiresAt > now`).
- `POST /assistant/api/actions/:actionId/approve` (`__session` + `Origin` check):
  1. Atomically in a Firestore transaction: verifies `action.userId === session.userId`, `status === 'pending'`, `expiresAt > now`, and `sha256(canonical(payload)) === payloadHash`, then marks `status = 'approved'`.
  2. Re-checks `preferences` (`act` level) and `secrets/google_oauth` scope.
  3. Decrypts `refresh_token` via KMS AAD (`userId`) and executes the **stored payload** (never model text) against Google Calendar/Tasks API.
  4. Marks `status = 'executed'`, appends confirmation to `users/{userId}/sessions/active`, and emits `action.approved` + `action.executed` (zero PII).
- `POST /assistant/api/actions/:actionId/reject`: marks `status = 'rejected'` and emits `action.rejected`.
- `POST /assistant/api/actions/:actionId/edit`: validates edited fields with `zod`, marks old action `rejected`, creates a new `pending_actions` doc with a fresh `payloadHash` and 15m TTL.
- **Limit:** Max **5 open** `pending_actions` per user.

---

## 5. Acceptance Criteria & Tests (`sprint3.test.ts`)
1. A write tool **never** mutates Google Calendar or Tasks directly; it only writes `pending_actions/{actionId}`.
2. Forged `approve` calls (wrong `userId`, tampered `payloadHash`, expired >15m, already executed replay, or missing `Origin`) are rejected (`401`/`403`/`409`).
3. Downgrading `calendarLevel` or `tasksLevel` from `act` to `read` immediately blocks both `propose_*` binding and `approve` execution.
4. OAuth callback with incremental consent revokes and aborts (`403`) if any scope outside the user's enabled capability set is returned.
5. `propose_*` tools cannot approve, edit, or execute actions (verified with prompt-injection test cases).
6. Zero-PII `logAction` events (`action.proposed`, `action.approved`, `action.rejected`, `action.executed`) verified.
