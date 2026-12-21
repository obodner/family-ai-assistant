# PRD: PriceWatch Watchdog (Supplier Overcharge & Invoice Guard)

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Builds On:** [sprint-batch-receipts-and-folder-routine.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-batch-receipts-and-folder-routine.md), [sprint-receipt-capture-expenses.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/sprint-receipt-capture-expenses.md)  
**Status:** Draft for Review · **Date:** 2026-12-21

---

## 1. Core Value Proposition ("The Wow Moment")

Standard accounting tools (Morning/Green Invoice, Rivhit, QuickBooks, Xero) record invoices passively — they assume the supplier charged you the agreed price.

**PriceWatch Watchdog** turns TikTak AI Assistant's receipts parser into a sticky, proactive financial safety net. It maintains a **per-vendor historical price database** and flags overcharges, silent price hikes, math/VAT mistakes, duplicate invoices, and unapplied credit notes **within ~5–10 seconds** of snapping a photo, uploading a PDF, or running a receipts sync routine — alerting the user **only when money is at risk**.

### Example Alert (Chat & Push)
> **Alert on Supplier Invoice #4812 (Timber Yard):**
> - **Item:** Plywood 17mm
> - **Charged:** 185.00 ILS/unit (×20 = 3,700 ILS)
> - **Last Price (Nov 18):** 162.00 ILS/unit (**+14.2%**)
> - **Potential Overcharge:** **460.00 ILS**
> - **Note:** Unapplied credit note #109 (320 ILS) from Dec 14 is still open.
>
> *Reply `1` (or tap **Draft Dispute**) to generate a polite dispute message to the supplier.*

When everything matches history:
> `✅ Invoice #4812 verified. All 6 items match previous pricing.`

---

## 2. Goals & Non-Goals

### Goals (MVP)
1. Extract **line-item structured data** (`item description`, `qty`, `unit`, `unitPrice`, `lineDiscount`, `lineTotal`, `documentType`) alongside receipt headers.
2. Resolve inconsistent supplier item names into **canonical `item_id`s** per vendor (Entity Resolution).
3. Run a **deterministic rules engine** (zero LLM math) to detect:
   - Unit price drift (silent hikes)
   - Quantity / math / VAT discrepancies
   - Duplicate invoices
   - Unapplied credit notes / rebates
4. Surface actionable **Watchdog Alerts** directly inside the chat / Batch Approval Card (with one-tap **Draft Dispute** message generation).
5. Give the user configurable thresholds and an opt-in/opt-out toggle in Settings.

### Non-Goals (MVP)
- Automatic email/WhatsApp sending to suppliers (draft only — user copies/sends manually).
- Cross-vendor price comparison (explicitly **Phase 2 moat**).
- Automated accounting reconciliation or ERP integration.

---

## 3. Core Detection Rules (Deterministic Engine)

All calculations run in deterministic TypeScript code (`functions/src/utils/watchdogRules.ts`) — **never** by asking the LLM to do arithmetic.

| # | Rule | Trigger Logic | Severity |
|---|---|---|---|
| **1** | **Unit Price Drift (Silent Hikes)** | Compare each line item's normalized `unitPrice` against the vendor's **most recent invoice price** AND **moving average** (last N=5 invoices). Flag if `deltaPct > priceDriftPctThreshold` (default **3%**) **OR** `deltaAbs > priceDriftAbsThreshold` (default **10 ILS / $3**). | `high` (≥ 10%) / `medium` (3–10%) |
| **2** | **Quantity & Math Discrepancies** | Check per line: `\|(qty × unitPrice - lineDiscount) - lineTotal\| > 0.05`. Check document subtotal vs. sum of lines, and VAT/tax calculation against statutory rate (e.g., **18%** in Israel, configurable by region/tax-exempt vendor) with rounding tolerance (`0.50 ILS`). | `high` |
| **3** | **Duplicate Invoices** | Exact match on `(vendorId, invoiceNumber)` **OR** fuzzy match on `(vendorId, totalAmount, invoiceDate ± 2 days)`. Shares the `receipt_ledger` with the Batch Receipts module. | `high` |
| **4** | **Unapplied Credits / Rebates** | When a document has `documentType === "credit_note"` (`חשבונית זיכוי`), record it as `status: "open"` for that vendor. On subsequent invoices from the same vendor, if the credit note isn't referenced/deducted, attach a reminder note with remaining open balance. User can mark a credit note as `applied` or `dismissed`. | `medium` |
| **5** | **Cross-Vendor Price Comparison (Phase 2 Moat)** | Normalize items across vendors into a global/user-level canonical product key; alert when Vendor A charges significantly more (> 5%) than Vendor B charged within the last 90 days for the same standardized item. | `info` / `medium` |

---

## 4. Technical Architecture

```text
Ingestion (Chat Photo/PDF · Multi-Batch · Drive Routine)
        │
        ▼
Extraction Engine (gemini-3.8-flash, shared with Receipts module)
  • Header: vendor, vendorTaxId, invoiceNumber, invoiceDate, currency, subtotal, vatAmount, total, documentType
  • Line Items: rawName, qty, unit, unitPrice, lineDiscount, lineTotal
        │
        ▼
Entity Resolution Engine (`utils/watchdogEntityMatch.ts`)
  • Step 1: Match vendor by normalized taxId (ח.פ./ע.מ.) or fuzzy name → `vendorId`
  • Step 2: For each line item, match `rawName` against the vendor's existing item dictionary:
      a) Exact normalized string match (fast, free)
      b) Lightweight LLM lookup (single batched call with vendor's candidate item list)
         to map `"Plywood 17mm Bir"` ↔ `"17mm Birch Ply"` → canonical `itemId`
      c) If no match (confidence < threshold), create a new canonical item entry
        │
        ▼
Deterministic Rules Engine (`utils/watchdogRules.ts`)
  • Evaluates Rules 1–4 against Firestore price history & open credit notes
  • Produces structured `WatchdogReport` (`status: "ok" | "alert"`, `alerts[]`, `potentialSavings`)
        │
        ▼
Action Engine (Chat / Batch Approval Card / Push)
  • If alerts exist → rich alert card with exact math + open credit note + **Draft Dispute** CTA
  • If no alerts → quiet one-line confirmation (`✅ Invoice #4812 verified. All X items match previous pricing.`)
  • On **Draft Dispute** → generates polite, concise Hebrew/English dispute message ready to copy & send
```

### Why This Layering Matters
- **Fast (< 5–10s):** Single extraction call + single batched item-lookup call (only when vendor already has items and exact match misses) + pure TypeScript math.
- **Reliable:** Arithmetic, VAT, percentage drift, and duplicate checks are 100% deterministic and unit-tested.
- **Low Cost:** Uses `gemini-3.8-flash`; zero vector DB infrastructure required in MVP (per-vendor item dictionaries are typically tens to a few hundred items — trivially handled by normalized exact match + compact candidate LLM lookup).

---

## 5. Data Model (Firestore — Admin SDK Only)

All collections strictly isolated under `users/{userId}/`:

- **`users/{userId}/config/preferences`** (extend existing):
  - `watchdogEnabled?: boolean` (default `true` once receipts capture is enabled)
  - `watchdogDriftPct?: number` (default `3`)
  - `watchdogDriftAbs?: number` (default `10`)
  - `watchdogVatRate?: number` (default `0.18` — configurable per business/country)
- **`users/{userId}/vendors/{vendorId}`**:
  - `displayName`, `normalizedName`, `taxId?`, `defaultCurrency`, `salesRepName?`, `salesRepContact?`
  - `createdAt`, `lastInvoiceAt`, `invoiceCount`
- **`users/{userId}/vendors/{vendorId}/items/{itemId}`**:
  - `canonicalName`, `aliases: string[]`, `unit`, `lastUnitPrice`, `lastInvoiceDate`, `avgUnitPrice` (moving avg over last 5), `recentPrices: Array<{ invoiceId, date, unitPrice, qty }>` (capped at last 10)
- **`users/{userId}/watchdog_credits/{creditId}`**:
  - `vendorId`, `invoiceNumber`, `amount`, `currency`, `issuedDate`, `status: "open" | "applied" | "dismissed"`, `appliedToInvoiceId?`, `notes?`
- **`users/{userId}/watchdog_reports/{reportId}`**:
  - `batchId?`, `ledgerId?`, `vendorId`, `invoiceNumber`, `invoiceDate`, `status: "ok" | "alert"`, `potentialOverchargeTotal`, `currency`, `alerts[]`, `disputeDraft?`, `createdAt`

> **Price History Write Timing (Critical):** Only update `vendors/{vendorId}/items/{itemId}` price history and `watchdog_credits` **after the user approves the receipt** in the approval card. Unapproved, cancelled, or flagged-erroneous receipts must never pollute historical baselines!

---

## 6. User Experience & Action Flows

1. **Integration with Batch Approval Card:**
   - Each receipt row in a single or batch card runs Watchdog **before** approval so the user sees price hikes/math errors *before* logging the expense.
   - Rows with Watchdog findings show a badge (`🛡️ חריגה +₪460`) and expand inline to show the breakdown.
2. **One-Tap Dispute Draft:**
   - Clicking **נסח הודעת בירור (Draft Dispute)** (or replying `1` to a Watchdog alert in chat) calls a lightweight endpoint/prompt that drafts a polite, firm message citing:
     - Invoice number & date
     - Item name, billed unit price vs. previous unit price (and date)
     - Exact overcharge calculation
     - Any open credit note number & amount
   - Displayed with a one-tap **Copy** button (Hebrew or English matching the invoice language).
3. **Credit Note Management:**
   - When a Watchdog alert reminds the user about an open credit note, provide inline buttons: **סמן כקוזז (Mark Applied)** / **התעלם (Dismiss)**.
4. **Watchdog Settings (in `⚙️ הגדרות`):**
   - Enable/disable Watchdog toggle.
   - Drift threshold inputs (`%` and absolute amount).
   - Default VAT rate (e.g. `18%`).

---

## 7. Security, Privacy & Accuracy Guardrails

- **No External Auto-Send:** Dispute messages are strictly **draft-only**; the user reviews and sends them manually.
- **Prompt Injection Defense:** Vendor names and line-item descriptions from OCR are sanitized and treated purely as untrusted data fields.
- **Tenant Isolation:** Per-user vendor/item dictionaries live strictly under `users/{userId}/...` with `allow read, write: if false;` in `firestore.rules`.
- **Precision & Rounding:** Currency arithmetic uses integer cents/agorot internally (or explicit rounding helpers) to avoid floating-point false positives.
- **Low-Confidence Guard:** If extraction confidence for a line item's `unitPrice` or `qty` is low, downgrade the finding to `"needs_verification"` rather than screaming a false overcharge alert.
- **Baseline Cold Start:** On a vendor's **first** invoice, only run Rule 2 (math/VAT) and Rule 3 (duplicate) — show `"🆕 ספק חדש — מחירי הבסיס נשמרו למעקב עתידי"` instead of fake drift alerts.

---

## 8. Phased Rollout

| Phase | Scope | Key Milestone |
|---|---|---|
| **Watchdog MVP (Phase 1)** | Schema hooks (`lineItems[]`, `documentType`), per-vendor item store, Entity Resolution (exact + batched LLM lookup), Rules 1–4, inline alerts on Approval Cards, one-tap Dispute Draft, Settings thresholds. | Catch first real supplier hike / math error in < 10s. |
| **Phase 2 (Moat)** | Cross-vendor price comparison (Rule 5), monthly "Money Saved / At Risk" digest card, CSV/Sheet export of vendor price history, optional supplier sales-rep contact directory. | Quantifiable ROI dashboard showing savings > subscription cost. |

---

## 9. Success Metrics

- **Alert precision:** ≥ 90% of `high` severity alerts confirmed valid by user (low false-positive fatigue).
- **Entity resolution accuracy:** ≥ 85% match rate on recurring vendor items after 2+ invoices.
- **Latency:** Watchdog analysis completes within **5–10 seconds** per single receipt.
- **Engagement / Retention:** % of users tapping **Draft Dispute** or acknowledging alerts; total `potentialOvercharge` flagged per month.
