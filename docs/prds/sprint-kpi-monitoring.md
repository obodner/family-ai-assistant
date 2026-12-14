# PRD: Hybrid KPI Monitoring & Soft Budget Alerts (GCP Monitoring + WhatsApp)

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Related PRDs:** [sprint_0_prd_core_routing_security.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint_0_prd_core_routing_security.md), [sprint-black-box-transparency.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-black-box-transparency.md)  
**Status:** Approved · **Date:** 2026-12-14

---

## 1. Problem & Goal

**TikTak AI Assistant** already emits structured zero-PII events to Cloud Logging (`logAction` in `functions/src/utils/auditLog.ts`), but currently lacks:
1. **Token & Cost Telemetry:** `chat.ts`, `voice.ts`, `research.ts`, and `routines.ts` do not capture Gemini `usageMetadata` (`promptTokenCount`, `candidatesTokenCount`, `cachedContentTokenCount`) or compute estimated spend in **NIS**.
2. **KPI Dashboards:** There is no consolidated view of overall & per-user usage, feature adoption, latency, and error rates.
3. **Monthly Soft-Budget Alerts:** There is no automated warning when overall or per-user monthly spend approaches a target.

**Goal (Hybrid Architecture):**
Minimize custom code and maintenance by using **GCP Cloud Monitoring** for all dashboards, charts, and system health, paired with a **minimal Firestore monthly NIS counter + WhatsApp Utility template alert** for accurate calendar-month soft-budget tracking:
- **Overall Monthly Soft Budget:** **25 NIS**
- **Per-User Monthly Soft Cap:** **4 NIS**
- **Alert Channel:** WhatsApp Utility template message to the operator (`ADMIN_USER_IDS`, resolved from `users/{userId}`).

**Non-Goals (MVP):**
- No custom Admin web UI (`public/admin.html`) or `/assistant/api/admin/*` HTTP endpoints.
- No user-facing usage/budget UI in the family PWA.
- No hard budget throttling or automatic request blocking (visibility & soft alerts only).

---

## 2. Core KPIs & Where They Live

### A. GCP Cloud Monitoring (Dashboards, Trends & System Health)
Powered by built-in Cloud Functions/Cloud Run metrics + **Log-based Metrics** derived from `logAction()` in `functions/src/utils/auditLog.ts`:

| Category | Metrics | Source |
|---|---|---|
| **LLM Tokens & Cost** | `inputTokens`, `outputTokens`, `cachedTokens`, `estimatedCostNis` (overall, per-model, per-feature, per-`userId`) | `logAction` on `llm.turn.completed`, `voice.transcribed`, `research.completed`, `routine.executed` |
| **User & Feature Usage** | Active `userId`s, chat turns, voice transcriptions, research jobs, routine runs, `tool.executed` by `toolName`, `action.proposed` / `approved` / `rejected` | Existing + enriched `logAction` events |
| **System Health & Performance** | Function execution count, error rate (5xx / `llm.error` / `tool.error` / `oauth.token_expired`), `durationMs` (avg / p95), rate-limit & daily-limit hits | Built-in Cloud Monitoring + `logAction` |

### B. Minimal Monthly NIS Tracker & WhatsApp Alerts (Calendar-Month Soft Caps)
Because Cloud Monitoring alert policies evaluate rolling windows rather than calendar-month-to-date per-user totals, a lightweight Firestore counter handles calendar-month NIS budget tracking:
- **Overall Monthly Budget:** `25 NIS` (configurable via `OVERALL_MONTHLY_BUDGET_NIS` env/config, default `25`).
- **Per-User Monthly Soft Cap:** `4 NIS` (configurable via `PER_USER_MONTHLY_SOFT_CAP_NIS` env/config, default `4`).
- **Thresholds:** `[0.75, 0.90, 1.00]` (75%, 90%, 100%).

---

## 3. Technical Architecture & Data Model

### A. Token & NIS Cost Instrumentation (`functions/src/utils/costCalculator.ts`)
- **Zero-PII Rule:** All telemetry and KPI records store only opaque `userId`, model IDs, numeric token counts, `durationMs`, and `estimatedCostNis`. Never log prompts, message text, phone numbers, or external IDs.
- **Pricing & FX Conversion:**
  - Centralize per-1M-token USD rates by `model` (e.g., `gemini-3.8-flash`, `gemini-2.5-flash`, `gemini-2.5-pro`, with a safe fallback rate) + configurable `USD_TO_NIS_RATE` (default e.g. `3.70`) so `estimatedCostNis` is deterministic.
- **Handler Updates:**
  - Extract `response.usageMetadata` in `chat.ts` (`LlmTurnResult`), `voice.ts`, `research.ts`, and `routines.ts`.
  - Extend `AuditMetadata` in `functions/src/utils/auditLog.ts` with optional `inputTokens`, `outputTokens`, `cachedTokens`, `totalTokens`, `estimatedCostNis`.

### B. Minimal Firestore Monthly Counters (`functions/src/utils/budgetTracker.ts`)
Updated fire-and-forget via atomic `FieldValue.increment(...)` after an LLM/API operation completes (never blocking or failing the user's request):

1. **`admin_usage_monthly/{YYYY-MM}`** (Overall monthly rollup)
   - `month`: `"YYYY-MM"`
   - `estimatedCostNis`: number
   - `totalTokens`: number
   - `turnCount`: number
   - `updatedAt`: Timestamp

2. **`admin_usage_monthly/{YYYY-MM}/users/{userId}`** (Per-user monthly rollup)
   - `userId`: string (opaque)
   - `month`: `"YYYY-MM"`
   - `estimatedCostNis`: number
   - `totalTokens`: number
   - `turnCount`: number
   - `updatedAt`: Timestamp

3. **`admin_alerts/{YYYY-MM}_{scope}_{userIdOrGlobal}_{thresholdPct}`** (Alert deduplication)
   - `scope`: `"overall" | "user"`
   - `userId?`: string
   - `month`: `"YYYY-MM"`
   - `thresholdPct`: number (`75 | 90 | 100`)
   - `currentSpendNis`: number
   - `budgetNis`: number
   - `triggeredAt`: Timestamp
   - `deliveryStatus`: `"sent" | "failed" | "skipped"`

- **Security (`firestore.rules`):** `admin_usage_monthly` and `admin_alerts` are strictly `allow read, write: if false;` from clients (Admin SDK only).

### C. WhatsApp Utility Template Alerting
- **Operator Target:** `ADMIN_USER_IDS` environment variable / secret (comma-separated opaque `userId`s from `users/{userId}`).
- **Trigger & Deduplication:**
  - When an atomic increment pushes overall MTD ≥ `25 NIS * threshold` or a user's MTD ≥ `4 NIS * threshold`, `budgetTracker.ts` attempts to create the deduped `admin_alerts/{id}` document (`create()` fails if already exists, guaranteeing at-most-once alert per month/scope/user/threshold).
  - On first creation, send a **WhatsApp Utility template message** to each configured `ADMIN_USER_IDS` recipient (using a pre-approved Meta Utility template, e.g. `budget_soft_alert_v1` with parameters: scope/user label, current NIS, budget NIS, percentage).
  - Also emit a structured `logAction("budget.threshold_crossed", ...)` warning to Cloud Logging.

### D. GCP Cloud Monitoring Setup (`docs/` or `infra/` runbook/script)
- Define Log-based Metrics in GCP Cloud Logging matching `jsonPayload.event`:
  - `tiktak_llm_cost_nis` (distribution/counter on `jsonPayload.estimatedCostNis`, labels: `model`, `userId`, `event`)
  - `tiktak_llm_tokens` (counter on `jsonPayload.totalTokens`, labels: `model`, `event`)
  - `tiktak_feature_events` (counter on `jsonPayload.event`, labels: `event`, `toolName`, `userId`)
  - `tiktak_turn_latency_ms` (distribution on `jsonPayload.durationMs`, labels: `event`, `model`)
- Import a single **Cloud Monitoring Dashboard JSON** (4 panels: Spend & Tokens, Active Users & Feature Usage, Tool & Action Funnel, Latency & Error Rate).

---

## 4. Phased Implementation Plan

| Phase | Scope | Key Deliverables |
|---|---|---|
| **Phase 1: Token & NIS Instrumentation** | Capture `usageMetadata`, compute NIS cost, enrich `logAction` | `costCalculator.ts`, `auditLog.ts` metadata fields, `chat.ts` / `voice.ts` / `research.ts` / `routines.ts` updates, unit tests. |
| **Phase 2: Monthly NIS Tracker & WhatsApp Alerts** | Atomic monthly counters, threshold evaluator, WhatsApp Utility template sender | `budgetTracker.ts`, `firestore.rules` lock-down, `ADMIN_USER_IDS` & `25 NIS` / `4 NIS` config, deduped WhatsApp template dispatch, unit tests. |
| **Phase 3: GCP Monitoring Dashboard & Runbook** | Log-based metrics & dashboard JSON | `docs/monitoring/` log-based metric definitions + importable GCP Cloud Monitoring dashboard JSON + Meta WhatsApp Utility template spec. |

---

## 5. Abuse & Privacy Considerations

- **Zero-PII in Logs & Alerts:** `logAction()` and `admin_usage_monthly` never store raw phone numbers, emails, or message content. The WhatsApp Utility template alert includes only the opaque `userId` (or short suffix) and numeric NIS amounts.
- **Fail-Open Telemetry:** If Firestore increment or WhatsApp alert delivery fails, log the error and never block or fail the user's assistant turn.
- **No Client Exposure:** `firestore.rules` denies all client read/write access to `admin_usage_monthly` and `admin_alerts`.
