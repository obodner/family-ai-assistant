# PRD: Phase 6 — Agile Scheduled Routines

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md) (§10, §13, §15 Phase 6)  
**Status:** Ready for Approval · **Date:** 2026-12-07

---

## 1. Goal & Security Guarantees
Allow users to schedule **any** recurring assistant routine in natural language—whether using Google services (*"כל בוקר ב-7:30 תקציר יומן ומשימות"*) or general/web tasks (*"פעם בשבוע סקירת סרטים חדשים"*, *"חידון טריוויה יומי"*)—while preserving strict unattended safety:

- **Agile User-Defined Prompts (No Fixed Templates):**
  - Each routine stores `title`, `prompt` (up to 600 chars, user-approved), `days[]` (`0..6`, e.g. daily `[0..6]`, Sun–Thu `[0..4]`, or weekly `[5]`), `time` (`HH:MM`), `tz` (default `Asia/Jerusalem`), and `allowedSources` (`gmail`, `calendar`, `tasks`, `web_search`).
- **Direct Creation + Transparent Summary & Injection Guard:**
  - Asking for a routine in chat calls `create_routine`, which saves the routine directly to `users/{userId}/routines/{routineId}` (no confirmation card) and returns the exact `title`, `prompt`, `days`, `time`, and `allowedSources` so the assistant displays what was scheduled and the user can immediately ask to tweak or delete it.
  - `create_routine` is **blocked in any turn that read `<external_untrusted_data>`** (emails, calendar, web) so injected external content cannot plant a scheduled routine.
  - The routine also appears in **הגדרות (Settings)** under **"רוטינות מתוזמנות"**, where the user can view, edit (`title`, `prompt`, `days`, `time`), pause/resume, trigger **"הרץ עכשיו"**, or delete it.
- **Restricted Unattended Tool Registry:**
  - Routine runs bind **only** the read-only tools matching the routine's `allowedSources` AND the user's current `preferences` & OAuth scopes (`search_gmail`, `read_gmail_thread`, `list_calendar_events`, `list_tasks`, `web_search`).
  - **Zero direct writes** are ever bound. Optional `propose_create_task` proposals (max 3 per run) are allowed only if `tasksLevel === "act"` and `allowTaskProposals === true`.
  - All external data enters wrapped in `<external_untrusted_data>`, and `stripAllUrls()` removes all URLs from the output.
- **Idempotency & DST Safety:**
  - `routineSchedulerTick` (`onSchedule("every 5 minutes")`) finds due enabled routines (`nextRunAt <= now`) and enqueues `processRoutineRunTask` (`europe-west1`) with `runKey = ${routineId}_${scheduledIso}`.
  - `routine_runs/{runKey}` ensures idempotency. Runs >2 hours late are skipped with an in-app notice.
  - `nextRunAt` is recomputed in the user's IANA timezone (`Asia/Jerusalem`) after each tick so DST transitions are handled accurately.
- **Quotas & Reliability:** Max **5 routines/user**, at most **1 run/day** each, auto-pause after **3 consecutive failures**. Generic Web Push only (*"הרוטינה שלך מוכנה"*).
- **Chat Display:** Routine outputs are saved in `users/{userId}/sessions/active` (`kind: "routine"`) and rendered in chat as a standard assistant speech bubble with a small **`רוטינה מתוזמנת`** label at the top.

---

## 2. Data Model & Rules
- `users/{userId}/routines/{routineId}` (owner read, Admin SDK write): `title`, `prompt`, `allowedSources[]`, `allowTaskProposals`, `days[]` (`0..6`), `time` (`HH:MM`), `tz` (`Asia/Jerusalem`), `enabled`, `nextRunAt`, `lastRunAt?`, `lastStatus?`, `failureCount`, `createdAt`
- `routine_runs/{runKey}` (Admin SDK only, TTL 30d): `routineId`, `userId`, `status`, `startedAt`, `finishedAt?`

---

## 3. Acceptance Criteria & Tests (`sprint6.test.ts`)
1. `create_routine` is blocked if external untrusted data was read in the same turn, and enforces max 5 routines/user.
2. `computeNextRunAt()` accurately calculates next `Asia/Jerusalem` run across daily, weekly, and DST boundaries.
3. Duplicate scheduler ticks with the same `runKey` execute at most once (`routine_runs/{runKey}`).
4. Runs >2 hours late are skipped with a notice; missing preconditions skip with notice; 3 consecutive failures auto-pause (`enabled = false`).
5. Unattended routine runs bind only the routine's `allowedSources` (read-only + `web_search`), never execute direct writes, and cap `propose_create_task` at 3 per run.
6. Zero-PII `logAction` events (`routine.proposed`, `routine.created`, `routine.executed`, `routine.skipped`, `routine.failed`) verified.
