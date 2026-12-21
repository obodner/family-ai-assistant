import {
  ExtractedReceipt,
  ReceiptLineItem,
  VendorItemDoc,
  WatchdogAlert,
  WatchdogCheckResult,
  WatchdogCreditDoc,
} from "../types/schema.js";

const DEFAULT_DRIFT_PCT = 3;
const DEFAULT_DRIFT_ABS = 10;
const DEFAULT_VAT_RATE = 0.18;
const LINE_MATH_TOLERANCE = 0.05;
const VAT_TOLERANCE = 0.5;

/**
 * Normalizes an item description for fast exact/alias matching.
 * @param {string} raw Raw line item description.
 * @return {string} Normalized key.
 */
export function normalizeItemName(raw: string): string {
  return (raw || "")
    .toLowerCase()
    .replace(/['"`״׳.,;:!?()[\]{}/\\_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Rounds a number to 2 decimal places using integer cents/agorot logic.
 * @param {number} val Numeric amount.
 * @return {number} Rounded amount.
 */
export function roundMoney(val: number): number {
  return Math.round((Number.isFinite(val) ? val : 0) * 100) / 100;
}

/**
 * Computes moving average unit price from the last N=5 price points.
 * @param {number[]} prices Historical unit prices (newest last).
 * @return {number} Rounded moving average.
 */
export function computeMovingAvg(prices: number[]): number {
  const recent = prices.slice(-5).filter((p) => Number.isFinite(p) && p > 0);
  if (recent.length === 0) return 0;
  const sum = recent.reduce((acc, p) => acc + p, 0);
  return roundMoney(sum / recent.length);
}

/**
 * Finds a matching canonical item from a vendor's existing item list using
 * fast exact normalized name and alias matching.
 * @param {string} rawName Raw line item name.
 * @param {VendorItemDoc[]} vendorItems Existing vendor items.
 * @return {VendorItemDoc | undefined} Matched item, if any.
 */
export function matchVendorItemExact(
  rawName: string,
  vendorItems: VendorItemDoc[]
): VendorItemDoc | undefined {
  const norm = normalizeItemName(rawName);
  if (!norm) return undefined;
  return vendorItems.find((item) => {
    if (item.normalizedName === norm) return true;
    return item.aliases.some((a) => normalizeItemName(a) === norm);
  });
}

export interface WatchdogRuleThresholds {
  driftPct?: number;
  driftAbs?: number;
  vatRate?: number;
}

export interface EvaluateWatchdogInput {
  extracted: ExtractedReceipt;
  isNewVendor: boolean;
  existingItems: VendorItemDoc[];
  openCredits: WatchdogCreditDoc[];
  isDuplicate?: boolean;
  duplicateReason?: string;
  thresholds?: WatchdogRuleThresholds;
}

/**
 * Evaluates deterministic Watchdog Rules 1–4 against extracted receipt data
 * and vendor price history. Pure TypeScript — zero LLM arithmetic.
 *
 * @param {EvaluateWatchdogInput} input Receipt, history, and thresholds.
 * @return {WatchdogCheckResult} Structured Watchdog evaluation report.
 */
export function evaluateWatchdogRules(
  input: EvaluateWatchdogInput
): WatchdogCheckResult {
  const {
    extracted,
    isNewVendor,
    existingItems,
    openCredits,
    isDuplicate,
    duplicateReason,
  } = input;
  const driftPct = input.thresholds?.driftPct ?? DEFAULT_DRIFT_PCT;
  const driftAbs = input.thresholds?.driftAbs ?? DEFAULT_DRIFT_ABS;
  const vatRate = input.thresholds?.vatRate ?? DEFAULT_VAT_RATE;
  const currency = extracted.currency || "₪";
  const alerts: WatchdogAlert[] = [];
  let potentialOverchargeTotal = 0;

  // Rule 3: Duplicate invoice
  if (isDuplicate) {
    alerts.push({
      type: "duplicate",
      severity: "high",
      messageHe: duplicateReason || "חשבונית כפולה זוהתה מול יומן הקבלות.",
    });
  }

  const lineItems: ReceiptLineItem[] = Array.isArray(extracted.lineItems) ?
    extracted.lineItems :
    [];

  // Rule 2a: Per-line quantity & math check
  let lineTotalSum = 0;
  for (const line of lineItems) {
    const qty = Number(line.qty) || 0;
    const unitPrice = Number(line.unitPrice) || 0;
    const discount = Number(line.lineDiscount) || 0;
    const lineTotal = Number(line.lineTotal) || 0;
    lineTotalSum += lineTotal;

    if (qty > 0 && unitPrice > 0 && lineTotal > 0) {
      const expected = roundMoney(qty * unitPrice - discount);
      const diff = roundMoney(Math.abs(expected - lineTotal));
      if (diff > LINE_MATH_TOLERANCE) {
        alerts.push({
          type: "math_error",
          severity: "high",
          itemName: line.rawName,
          qty,
          chargedUnitPrice: unitPrice,
          ...(lineTotal > expected ? {overchargeAmount: diff} : {}),
          messageHe:
            `טעות חישוב בשורה "${line.rawName}": ` +
            `${qty}×${currency}${unitPrice} = ${currency}${expected}, ` +
            `חויב ${currency}${lineTotal}.`,
        });
        if (lineTotal > expected) {
          potentialOverchargeTotal += diff;
        }
      }
    }

    // Rule 1: Unit price drift against vendor's last known price
    if (
      !isNewVendor &&
      unitPrice > 0 &&
      extracted.documentType !== "credit_note"
    ) {
      const matched = matchVendorItemExact(line.rawName, existingItems);
      if (matched && matched.lastUnitPrice > 0) {
        const prev = matched.lastUnitPrice;
        const deltaAbs = roundMoney(unitPrice - prev);
        const deltaPct = roundMoney((deltaAbs / prev) * 100);
        if (deltaAbs > 0 && (deltaPct > driftPct || deltaAbs > driftAbs)) {
          const effQty = qty > 0 ? qty : 1;
          const overcharge = roundMoney(deltaAbs * effQty);
          potentialOverchargeTotal += overcharge;
          const dateNote = matched.lastInvoiceDate ?
            ` (${matched.lastInvoiceDate})` :
            "";
          alerts.push({
            type: "price_drift",
            severity: deltaPct >= 10 ? "high" : "medium",
            itemName: line.rawName,
            chargedUnitPrice: unitPrice,
            lastUnitPrice: prev,
            lastInvoiceDate: matched.lastInvoiceDate,
            qty: effQty,
            deltaPct,
            overchargeAmount: overcharge,
            messageHe:
              `התייקרות ב-"${line.rawName}": ${currency}${unitPrice} ` +
              `לעומת ${currency}${prev}${dateNote} (+${deltaPct}%, ` +
              `פער ${currency}${overcharge}).`,
          });
        }
      }
    }
  }

  // Rule 2b: Subtotal vs VAT math check (when both provided)
  if (
    extracted.subtotal !== undefined &&
    extracted.subtotal !== null &&
    extracted.subtotal > 0 &&
    extracted.vatAmount !== undefined &&
    extracted.vatAmount !== null &&
    extracted.vatAmount > 0 &&
    vatRate > 0
  ) {
    const expectedVat = roundMoney(extracted.subtotal * vatRate);
    const vatDiff = roundMoney(Math.abs(expectedVat - extracted.vatAmount));
    if (vatDiff > VAT_TOLERANCE) {
      const pctLabel = Math.round(vatRate * 100);
      alerts.push({
        type: "vat_error",
        severity: "high",
        ...(extracted.vatAmount > expectedVat ?
          {overchargeAmount: vatDiff} :
          {}),
        messageHe:
          `פער במע״מ (${pctLabel}%): צפוי ${currency}${expectedVat}, ` +
          `חויב ${currency}${extracted.vatAmount}.`,
      });
      if (extracted.vatAmount > expectedVat) {
        potentialOverchargeTotal += vatDiff;
      }
    }
  }

  // Rule 2c: Sum of lines vs subtotal (B2B pre-VAT) OR total (B2C VAT-incl.)
  if (
    lineItems.length > 0 &&
    extracted.subtotal !== undefined &&
    extracted.subtotal !== null &&
    extracted.subtotal > 0
  ) {
    const sumRounded = roundMoney(lineTotalSum);
    const subDiff = roundMoney(Math.abs(sumRounded - extracted.subtotal));
    const matchesPreVat = subDiff <= VAT_TOLERANCE;
    const matchesTotal =
      extracted.amount > 0 &&
      Math.abs(sumRounded - extracted.amount) <= VAT_TOLERANCE;
    const matchesVatInclusive =
      vatRate > 0 &&
      Math.abs(sumRounded - roundMoney(extracted.subtotal * (1 + vatRate))) <=
        VAT_TOLERANCE;
    if (!matchesPreVat && !matchesTotal && !matchesVatInclusive) {
      alerts.push({
        type: "math_error",
        severity: "medium",
        ...(extracted.subtotal > sumRounded ?
          {overchargeAmount: subDiff} :
          {}),
        messageHe:
          `סיכום שורות (${currency}${sumRounded}) אינו תואם לסה״כ לפני מע״מ ` +
          `(${currency}${extracted.subtotal}).`,
      });
    }
  }

  // Rule 4: Open unapplied credit notes for this vendor
  if (extracted.documentType !== "credit_note" && openCredits.length > 0) {
    const invRef = (extracted.invoiceNumber || "").toLowerCase();
    const descRef = (extracted.description || "").toLowerCase();
    for (const credit of openCredits) {
      if (credit.status !== "open") continue;
      const cInv = (credit.invoiceNumber || "").toLowerCase();
      const referenced =
        cInv && (descRef.includes(cInv) || invRef.includes(cInv));
      if (!referenced) {
        alerts.push({
          type: "open_credit",
          severity: "medium",
          creditId: credit.creditId,
          creditInvoiceNumber: credit.invoiceNumber,
          creditAmount: credit.amount,
          messageHe:
            `חשבונית זיכוי פתוחה #${credit.invoiceNumber} ` +
            `(${credit.currency}${credit.amount} מ-${credit.issuedDate}) ` +
            "טרם קוזזה.",
        });
      }
    }
  }

  potentialOverchargeTotal = roundMoney(potentialOverchargeTotal);

  if (alerts.length === 0) {
    if (isNewVendor) {
      return {
        status: "new_vendor",
        potentialOverchargeTotal: 0,
        currency,
        alerts: [
          {
            type: "new_vendor",
            severity: "info",
            messageHe: "ספק חדש — מחירי הבסיס יישמרו למעקב עתידי לאחר אישור.",
          },
        ],
        summaryLine: "🆕 ספק חדש — יישמר למעקב",
        vendorName: extracted.vendor,
        invoiceNumber: extracted.invoiceNumber,
        invoiceDate: extracted.invoiceDate,
      };
    }
    const itemCount = lineItems.length;
    return {
      status: "ok",
      potentialOverchargeTotal: 0,
      currency,
      alerts: [],
      summaryLine:
        itemCount > 0 ?
          `✅ תואם למחירים קודמים (${itemCount} פריטים)` :
          "✅ אומת — ללא חריגות",
      vendorName: extracted.vendor,
      invoiceNumber: extracted.invoiceNumber,
      invoiceDate: extracted.invoiceDate,
    };
  }

  const highCount = alerts.filter((a) => a.severity === "high").length;
  const summaryLine =
    potentialOverchargeTotal > 0 ?
      `🛡️ חריגה +${currency}${potentialOverchargeTotal}` :
      `🛡️ ${alerts.length} התראות${highCount > 0 ? " (חשוב)" : ""}`;

  return {
    status: "alert",
    potentialOverchargeTotal,
    currency,
    alerts,
    summaryLine,
    vendorName: extracted.vendor,
    invoiceNumber: extracted.invoiceNumber,
    invoiceDate: extracted.invoiceDate,
  };
}

/**
 * Generates a polite, accurate Hebrew dispute message draft ready for the
 * user to copy and send to the supplier's sales representative.
 *
 * @param {object} input Vendor, invoice metadata, and Watchdog alerts.
 * @return {string} Draft dispute message text.
 */
export function buildDisputeDraftText(input: {
  vendorName: string;
  invoiceNumber?: string;
  invoiceDate?: string;
  currency?: string;
  alerts: WatchdogAlert[];
}): string {
  const cur = input.currency || "₪";
  const invLabel = input.invoiceNumber ? ` #${input.invoiceNumber}` : "";
  const dateLabel = input.invoiceDate ? ` מתאריך ${input.invoiceDate}` : "";
  const lines: string[] = [
    `שלום צוות ${input.vendorName},`,
    "",
    `בדקתי את חשבונית${invLabel}${dateLabel} ושמתי לב למספר נקודות לבירור:`,
    "",
  ];

  for (const alert of input.alerts) {
    if (alert.type === "new_vendor") continue;
    if (alert.type === "price_drift" && alert.itemName) {
      const prevDate = alert.lastInvoiceDate ?
        ` (${alert.lastInvoiceDate})` :
        "";
      lines.push(
        `• פריט: ${alert.itemName} — חויב ${cur}${alert.chargedUnitPrice} ` +
          `ליח׳ לעומת מחיר קודם ${cur}${alert.lastUnitPrice}${prevDate} ` +
          `(+${alert.deltaPct}%). פער: ${cur}${alert.overchargeAmount}.`
      );
    } else if (alert.type === "open_credit") {
      lines.push(
        `• נשמח לקזז חשבונית זיכוי פתוחה #${alert.creditInvoiceNumber || ""} ` +
          `על סך ${cur}${alert.creditAmount || 0}.`
      );
    } else {
      lines.push(`• ${alert.messageHe}`);
    }
  }

  lines.push("");
  lines.push("נשמח לבדיקה ועדכון/זיכוי בהתאם. תודה מראש!");
  return lines.join("\n");
}
