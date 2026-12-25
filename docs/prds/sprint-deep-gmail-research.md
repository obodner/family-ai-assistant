# PRD: Deep Gmail Research (General-Purpose Background Mail Analysis)

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Related PRDs:** [sprint-4-5-voice-research.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-4-5-voice-research.md), [sprint-batch-receipts-and-folder-routine.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-batch-receipts-and-folder-routine.md)  
**Status:** Approved · **Date:** 2026-12-21

---

## 1. Problem & Goal

Today, TikTak's Gmail connector already grants full read-only access (`https://www.googleapis.com/auth/gmail.readonly`), but the chat tool wrapper (`search_gmail`) is intentionally limited to fast Q&A:
- `maxResults: 10` per call with **no pagination** (`pageToken`).
- `MAX_TOOL_ITERATIONS = 5` per chat turn (at most ~50 emails).
- No graceful final summary when the loop cap is reached — chat falls back to *"לא הצלחתי להפיק תשובה כרגע"*.

**Goal:** Enable users to run **general-purpose, full-inbox or date-range Gmail analyses** (e.g., *"Find all recurring services I paid for in 2026, monthly/annual cadence, and amounts, and save as a local document"*) as an asynchronous background job with:
1. Real pagination up to **2,000 emails per job**.
2. A **2-pass hybrid fetch** (metadata/snippets first → selective plain-text bodies only for high-signal matches missing details).
3. Safe **map-reduce synthesis** saved as a **local document** (`users/{userId}/documents/{docId}` under **📁 מסמכים**).
4. Live progress + **Cancel anytime** + chat & Web Push notification on completion.
5. **10 jobs / month / user** (no arbitrary daily limit).

### Explicitly Out of Scope (MVP)
- **Parsing non-invoice attachments or PDFs over 2 MB / beyond the 30-PDF cap.** Any overflow PDFs are clearly flagged `"סכום בקובץ מצורף — מעבר למכסה (30)"` rather than guessed.
- **Mixing web search with private Gmail data** in the same job (strict privacy isolation from `processResearchJob`).
- **Auto-modifying Gmail** (labels, archiving, deleting, replying) — remains 100% read-only.

---

## 2. Truth-Mode Verification of Constraints & Architecture

| Assumption / Design Point | Verified Reality | Final Design |
|---|---|---|
| **Can `gmail.readonly` read all 2026 emails?** | Yes — zero OAuth scope changes needed. | Reuse existing `gmail.readonly` token. |
| **Is snippet-only enough for amounts/cadence?** | **No.** Many invoices only show the amount in the email body (not the 100–200 char snippet). | **2-Pass Hybrid:** Pass 1 scans metadata+snippets (up to 2,000). Pass 2 fetches plain-text body (`format=full`, stripped & capped at 1,500 chars) only for up to **100** candidate emails missing key fields. |
| **How fast is fetching 2,000 emails?** | Gmail API allows **250 quota units/sec/user**, and each `messages.get` costs **5 units** (~40–50 req/sec max). Fetching 2,000 at 20 concurrent would trigger `429 rateLimitExceeded`. | Cap concurrency at **6–8 parallel `messages.get` calls** with exponential backoff on `429`/`5xx`. Honest runtime: **~45–90 seconds** for a full 2,000-email scan (less when pre-filtered). |
| **What does a worst-case 2,000-email job cost?** | Using `costCalculator.ts` (`gemini-3.8-flash`: `$0.15/1M` in, `$0.60/1M` out, `3.7 ₪/USD`):<br>• Pass 1 (2,000 × ~150 tok = 300K in): `~$0.045` (`~₪0.17`)<br>• Pass 2 (100 bodies × ~400 tok = 40K in): `~$0.006` (`~₪0.02`)<br>• Pass 3 (up to 30 PDFs ≤ 2 MB): `~₪0.06`<br>• Reduce (~15K in / ~5K out): `~$0.005` (`~₪0.02`) | **~₪0.27 max per job** (~₪0.08–₪0.15 typical). All **10 jobs/month** at max cap ≈ **~₪2.70/month** (safely inside `₪4/user/month` soft cap). |
| **Why not reuse `processResearchJob`?** | `processResearchJob` is strictly **zero-private-data web grounding**. Mixing Gmail data into grounded search risks leaking private email snippets into search queries. | Create a dedicated isolated worker: **`processGmailResearchJobTask`** (zero web tools, zero external calls except Gmail API & Vertex AI). |

---

## 3. Better Alternative Check

We evaluated 3 implementation options:
1. **Option A — Raise `search_gmail` to `maxResults: 50` inside chat:** Fails for full-year queries (still hits chat turn latency & token limits, no progress UI, poor accuracy on large inboxes).
2. **Option B — One-off hardcoded "subscription audit":** Too narrow; wouldn't help users asking for school summaries, travel bookings, medical receipts, tax prep, etc.
3. **Option C — General-purpose 2-Pass Map-Reduce Background Job *(Chosen)*:** Handles *any* Gmail research request, reuses existing `gmail.readonly`, stays cheap via snippet-first filtering, protects against `429` throttling, saves directly to **📁 מסמכים**, and never blocks chat.

---

## 4. User Flow

1. **Trigger from Chat:** User asks a broad Gmail question (e.g., *"עבור על כל המיילים מ-2026 וצור דו״ח שירותים בתשלום כמסמך מקומי"*).
2. **Proposal Card (HITL — zero surprise scans):**
   - Chat tool `propose_gmail_research` creates a pending `gmail_research_jobs/{jobId}` proposal showing:
     - **נושא הדו״ח:** (e.g., *"דו״ח שירותים ומנויים בתשלום — 2026"*)
     - **טווח / סינון Gmail מוצע:** (e.g., `after:2026/01/01 before:2027/01/01`, or narrower keywords if appropriate)
     - **מגבלה:** עד `2,000` מיילים · מכסה חודשית: `X/10`
     - Buttons: **▶ התחל סריקה** / **❌ ביטול** (plus ability to clarify/refine scope first if ambiguous).
3. **Background Execution (`processGmailResearchJobTask`):**
   - Shows a compact live progress card in chat (`"סורק מיילים... 450/1,820"`, `"מנתח פרטים..."`, `"כותב דו״ח..."`) with a **`בטל סריקה`** button.
   - Respects cancellation immediately between pages/chunks (never overwrites `"cancelled"`).
4. **Completion:**
   - Saves a formatted Hebrew Markdown report to `users/{userId}/documents/{docId}` (visible in **📁 מסמכים**, editable/printable/exportable).
   - Posts a concise summary message in chat with the count of emails scanned, findings count, any unparsed PDF notes, and a link/instruction to open it in **מסמכים**.
   - Sends a Web Push notification if enabled.

---

## 5. Technical Pipeline (Map-Reduce)

1. **Query Planning:** Use the approved `gmailQuery` (always scoped safely, e.g. `after:2026/01/01 before:2027/01/01 -in:spam -in:trash`).
2. **List IDs (`messages.list`):** Paginate with `pageToken` (`maxResults: 500` per page) until exhausted or **2,000 message IDs** collected. Collapse duplicates by `threadId` where helpful (keeping latest message or unique messages).
3. **Pass 1 — Metadata + Snippet Fetch:**
   - `GET .../messages/{id}?format=metadata&metadataHeaders=Subject&metadataHeaders=From&metadataHeaders=Date`
   - Concurrency **6–8**, exponential backoff on HTTP `429` / `5xx`.
   - Persist progress counter to Firestore every ~150 messages so UI stays responsive.
4. **Map Phase (Chunk Extraction — `gemini-3.8-flash`):**
   - Split messages into chunks of **~150 emails** (JSON array of `{ id, date, from, subject, snippet }`).
   - Treat all email text strictly as **UNTRUSTED DATA** (zero tool calls).
   - Output structured JSON per chunk:
     - `findings[]`: `{ messageId, date, entity, summary, amount?, currency?, cadence?, needsFullBody: boolean, hasAttachmentNote?: boolean }`
5. **Pass 2 — Selective Body Fetch (only when needed):**
   - Filter `findings` where `needsFullBody === true`, capped at **100 messages**.
   - Fetch `format=full`, extract plain-text part (strip HTML tags/scripts/styles cleanly), truncate to **1,500 chars** per email.
   - Run lightweight enrichment extraction on those bodies to fill missing amounts, dates, or cadences.
6. **Pass 3 — Bounded PDF Invoice Extraction (reusing `receiptExtractor.ts`):**
   - Triggered only for matched findings whose amount is **still missing** after Pass 2 and that contain a PDF attachment ≤ **2 MB**.
   - Hard cap: **30 PDFs per job** (concurrency 3). Overflow PDFs are clearly noted `"סכום בקובץ מצורף — מעבר למכסה (30)"`.
7. **Reduce Phase (Final Report Synthesis — `gemini-3.8-flash`):**
   - Deduplicate repeated monthly receipts, group clearly (e.g., Markdown table: Service | Cadence | Amount | Last Date | Notes), compute deterministic totals in TypeScript where possible, strip/sanitize raw URLs, and save to `users/{userId}/documents/{docId}`.
7. **Always Strip `undefined`:** Apply recursive `undefined`-stripping before any Firestore write (lesson learned from Watchdog batch bug).

---

## 6. Complementary Chat Fix (`chat.ts`)

Independent of Deep Gmail Research, add a **graceful final fallback** in `processAssistantTurn`:
- When the tool loop reaches `MAX_TOOL_ITERATIONS` with no final text, issue **one final tool-less `generateContent` call** instructing the model to summarize what it already gathered and clearly note that the search was partial (suggesting a Deep Gmail Research job when appropriate).
- Result: chat never dies with a cryptic *"unable to answer right now"* message.

---

## 7. Data Model & Security Rules

- **`gmail_research_jobs/{jobId}`** (Admin SDK only — `allow read, write: if false;`):
  - `jobId`, `userId`, `title`, `userPrompt`, `gmailQuery`, `maxEmails` (default `2000`), `status` (`"pending" | "running" | "completed" | "cancelled" | "failed"`), `stage` (`"listing" | "fetching_meta" | "analyzing" | "fetching_bodies" | "synthesizing"`), `progress` (`{ scanned, total, matched }`), `docId?`, `errorMessage?`, `createdAt`, `updatedAt`, `expiresAt` (7-day TTL).
- **`users/{userId}/quotas/gmail_audit_{YYYY-MM}`** (Admin SDK only):
  - `count` (enforced **max 10 / month** via Firestore transaction), `updatedAt`.
- **API Endpoints (on `assistantApi`):**
  - `GET /assistant/api/gmail-research/open` — list pending/running jobs for chat card.
  - `POST /assistant/api/gmail-research/:jobId/start` — atomically checks monthly quota (`< 10`), locks status `"running"`, enqueues `processGmailResearchJobTask`.
  - `POST /assistant/api/gmail-research/:jobId/cancel` — marks `"cancelled"`.
- **Cloud Tasks Worker:**
  - `processGmailResearchJobTask` (`europe-west1`, `memory: "512MiB"`, `timeoutSeconds: 300`, `maxAttempts: 1` to avoid duplicate runs).

---

## 8. Security & Privacy Guardrails

- **Prompt Injection Defense:** Zero tool calls enabled during Map/Reduce LLM steps; email content strictly passed inside JSON data blocks with explicit untrusted-data framing.
- **No Web Leakage:** `processGmailResearchJobTask` has zero web-search access.
- **URL Sanitization:** Strip untrusted links before persisting final Markdown (`stripAllUrls` or allowlist).
- **Multi-Tenant Isolation:** Every job checks `job.userId === session.userId`; all outputs saved strictly under `users/{userId}/documents/{docId}`.
- **Audit & Cost Telemetry:** Log token usage to `recordMonthlyUsageAndCheckAlerts` so spend counts accurately toward the `₪4/user/month` soft cap.

---

## 9. Success Metrics

- **Full-year completion:** Successfully processes 1,500–2,000 emails in **< 2 minutes** with zero `429` failures.
- **Cost efficiency:** Average job cost **≤ ₪0.15** (worst-case 2,000 emails **≤ ₪0.25**).
- **No hallucinated invoice amounts:** Emails whose amounts exist only in PDF attachments are explicitly flagged instead of guessed.
- **Zero silent chat failures:** 0 occurrences of *"unable to answer right now"* caused by `MAX_TOOL_ITERATIONS`.
