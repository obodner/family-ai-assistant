import {Timestamp} from "firebase-admin/firestore";
import {describe, expect, it} from "vitest";
import {
  buildDisputeDraftText,
  computeMovingAvg,
  evaluateWatchdogRules,
  matchVendorItemExact,
  normalizeItemName,
} from "../utils/watchdogRules.js";
import {
  ExtractedReceipt,
  VendorItemDoc,
  WatchdogCreditDoc,
} from "../types/schema.js";

/**
 * Creates a sample VendorItemDoc for unit tests.
 * @param {Partial<VendorItemDoc>} overrides Field overrides.
 * @return {VendorItemDoc} Sample vendor item.
 */
function makeItem(overrides: Partial<VendorItemDoc> = {}): VendorItemDoc {
  return {
    itemId: "item-1",
    canonicalName: "Plywood 17mm Birch",
    normalizedName: normalizeItemName("Plywood 17mm Birch"),
    aliases: ["17mm Birch Ply"],
    unit: "unit",
    lastUnitPrice: 162,
    lastInvoiceDate: "18-11-2026",
    avgUnitPrice: 160,
    recentPrices: [],
    updatedAt: Timestamp.fromMillis(Date.UTC(2026, 10, 18)),
    ...overrides,
  };
}

/**
 * Creates a sample open WatchdogCreditDoc for unit tests.
 * @param {Partial<WatchdogCreditDoc>} overrides Field overrides.
 * @return {WatchdogCreditDoc} Sample credit note.
 */
function makeCredit(
  overrides: Partial<WatchdogCreditDoc> = {}
): WatchdogCreditDoc {
  return {
    creditId: "cred-1",
    vendorId: "vend-1",
    vendorName: "Timber Yard",
    invoiceNumber: "109",
    amount: 320,
    currency: "₪",
    issuedDate: "14-12-2026",
    status: "open",
    createdAt: Timestamp.fromMillis(Date.UTC(2026, 11, 14)),
    ...overrides,
  };
}

/**
 * Creates a sample ExtractedReceipt for unit tests.
 * @param {Partial<ExtractedReceipt>} overrides Field overrides.
 * @return {ExtractedReceipt} Sample extracted receipt.
 */
function makeReceipt(
  overrides: Partial<ExtractedReceipt> = {}
): ExtractedReceipt {
  return {
    isFinancialReceipt: true,
    confidence: 0.96,
    documentType: "invoice",
    expenseGroup: "ציוד וחומרי גלם",
    expenseType: "חומרי עבודה - שוטף",
    vendor: "Timber Yard",
    invoiceNumber: "4812",
    invoiceDate: "20-12-2026",
    amount: 4366,
    subtotal: 3700,
    vatAmount: 666,
    currency: "₪",
    description: "דיקט 17 מ״מ",
    receiptFileName: "Timber Yard 20-12-2026.pdf",
    lineItems: [
      {
        rawName: "17mm Birch Ply",
        qty: 20,
        unit: "unit",
        unitPrice: 185,
        lineTotal: 3700,
      },
    ],
    ...overrides,
  };
}

describe("watchdogRules engine", () => {
  it("computes moving average from the last 5 prices", () => {
    expect(computeMovingAvg([100, 100, 100, 200, 200, 200, 200])).toBe(180);
  });

  it("matches vendor items by normalized name or alias", () => {
    const items = [makeItem()];
    expect(matchVendorItemExact("17mm-birch ply!", items)?.itemId).toBe(
      "item-1"
    );
    expect(matchVendorItemExact("Unknown Bolt", items)).toBeUndefined();
  });

  it("flags unit price drift + open credit notes with exact overcharge", () => {
    const res = evaluateWatchdogRules({
      extracted: makeReceipt(),
      isNewVendor: false,
      existingItems: [makeItem()],
      openCredits: [makeCredit()],
      thresholds: {driftPct: 3, driftAbs: 10, vatRate: 0.18},
    });
    expect(res.status).toBe("alert");
    expect(res.potentialOverchargeTotal).toBe(460);
    expect(res.alerts.some((a) => a.type === "price_drift")).toBe(true);
    expect(res.alerts.some((a) => a.type === "open_credit")).toBe(true);

    const draft = buildDisputeDraftText({
      vendorName: "Timber Yard",
      invoiceNumber: "4812",
      invoiceDate: "20-12-2026",
      currency: "₪",
      alerts: res.alerts,
    });
    expect(draft).toContain("#4812");
    expect(draft).toContain("460");
    expect(draft).toContain("#109");
  });

  it("flags line math and VAT discrepancies", () => {
    const res = evaluateWatchdogRules({
      extracted: makeReceipt({
        subtotal: 1000,
        vatAmount: 250,
        amount: 1250,
        lineItems: [
          {
            rawName: "New Item",
            qty: 5,
            unitPrice: 100,
            lineTotal: 600,
          },
        ],
      }),
      isNewVendor: true,
      existingItems: [],
      openCredits: [],
      thresholds: {vatRate: 0.18},
    });
    expect(res.status).toBe("alert");
    expect(res.alerts.some((a) => a.type === "math_error")).toBe(true);
    expect(res.alerts.some((a) => a.type === "vat_error")).toBe(true);
  });

  it("skips drift alerts on a new vendor cold start", () => {
    const res = evaluateWatchdogRules({
      extracted: makeReceipt({
        subtotal: 3700,
        vatAmount: 666,
      }),
      isNewVendor: true,
      existingItems: [],
      openCredits: [],
    });
    expect(res.status).toBe("new_vendor");
    expect(res.potentialOverchargeTotal).toBe(0);
  });

  it("accepts Israeli B2C VAT-inclusive line totals", () => {
    const res = evaluateWatchdogRules({
      extracted: makeReceipt({
        subtotal: 207.46,
        vatAmount: 37.34,
        amount: 244.8,
        lineItems: [
          {
            rawName: "נעליים",
            qty: 1,
            unitPrice: 244.8,
            lineTotal: 244.8,
          },
        ],
      }),
      isNewVendor: false,
      existingItems: [],
      openCredits: [],
      thresholds: {vatRate: 0.18},
    });
    expect(res.status).toBe("ok");
    expect(res.alerts).toHaveLength(0);
  });

  it("returns quiet ok confirmation when prices and math match", () => {
    const res = evaluateWatchdogRules({
      extracted: makeReceipt({
        subtotal: 3240,
        vatAmount: 583.2,
        amount: 3823.2,
        lineItems: [
          {
            rawName: "Plywood 17mm Birch",
            qty: 20,
            unitPrice: 162,
            lineTotal: 3240,
          },
        ],
      }),
      isNewVendor: false,
      existingItems: [makeItem()],
      openCredits: [],
    });
    expect(res.status).toBe("ok");
    expect(res.alerts).toHaveLength(0);
    expect(res.summaryLine).toContain("✅");
  });
});
