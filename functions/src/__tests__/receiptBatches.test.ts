import {describe, expect, it} from "vitest";
import {
  buildCompositeLedgerKey,
  computeContentHash,
  normalizeVendorKey,
  summarizeBatchItems,
} from "../utils/receiptLedger.js";
import {
  buildArchiveReceiptFileName,
  inferReceiptExtension,
} from "../services/receiptExtractor.js";
import {isReceiptRoutineDue} from "../handlers/receiptBatches.js";
import {
  ExtractedReceiptSchema,
  ReceiptBatchItem,
  ReceiptBatchUploadRequestSchema,
} from "../types/schema.js";

describe("receiptLedger helpers", () => {
  it("computes stable SHA-256 content hashes", () => {
    const b64 = Buffer.from("receipt-bytes-123").toString("base64");
    const h1 = computeContentHash(b64);
    const h2 = computeContentHash(b64);
    expect(h1).toHaveLength(64);
    expect(h1).toBe(h2);
  });

  it("normalizes vendor names consistently", () => {
    expect(normalizeVendorKey("חברת מנדלסון בע\"מ")).toBe("חברת מנדלסון בע מ");
    expect(normalizeVendorKey("  Timber_Yard (Ltd.) ")).toBe(
      "timber yard ltd"
    );
  });

  it("builds composite keys using invoice number first, else amount", () => {
    expect(buildCompositeLedgerKey("Timber Yard", "4812", 3700)).toBe(
      "timber yard|inv:4812"
    );
    expect(buildCompositeLedgerKey("Timber Yard", "", 19.99)).toBe(
      "timber yard|amt:1999"
    );
    expect(buildCompositeLedgerKey("", "123", 100)).toBe("");
  });

  it("summarizes mixed batch item statuses accurately", () => {
    const items: ReceiptBatchItem[] = [
      {
        itemId: "1",
        originalFileName: "a.jpg",
        mimeType: "image/jpeg",
        contentHash: "h1",
        status: "valid",
        checked: true,
        watchdogSummary: "Price hike +14%",
      },
      {
        itemId: "2",
        originalFileName: "b.jpg",
        mimeType: "image/jpeg",
        contentHash: "h2",
        status: "duplicate",
        checked: false,
      },
      {
        itemId: "3",
        originalFileName: "c.pdf",
        mimeType: "application/pdf",
        contentHash: "h3",
        status: "needs_review",
        checked: false,
      },
      {
        itemId: "4",
        originalFileName: "d.jpg",
        mimeType: "image/jpeg",
        contentHash: "h4",
        status: "error",
        checked: false,
      },
    ];
    expect(summarizeBatchItems(items)).toEqual({
      total: 4,
      valid: 1,
      duplicate: 1,
      needsReview: 2,
      watchdogAlerts: 1,
    });
  });
});

describe("receiptExtractor helpers", () => {
  it("infers file extensions and builds clean archive filenames", () => {
    expect(inferReceiptExtension("application/pdf", "scan")).toBe("pdf");
    expect(inferReceiptExtension("image/png", "photo.bin")).toBe("png");
    expect(
      buildArchiveReceiptFileName(
        "מנדלסון",
        "01/01/2026",
        "image/jpeg",
        "IMG_1234.jpg"
      )
    ).toBe("מנדלסון 01-01-2026.jpg");
  });

  it("validates Watchdog-ready extracted receipts with lineItems", () => {
    const parsed = ExtractedReceiptSchema.parse({
      isFinancialReceipt: true,
      confidence: 0.94,
      documentType: "invoice",
      vendor: "Timber Yard",
      invoiceNumber: "4812",
      invoiceDate: "20-12-2026",
      subtotal: 3700,
      vatAmount: 666,
      amount: 4366,
      currency: "₪",
      lineItems: [
        {
          rawName: "Plywood 17mm",
          qty: 20,
          unit: "unit",
          unitPrice: 185,
          lineTotal: 3700,
        },
      ],
    });
    expect(parsed.documentType).toBe("invoice");
    expect(parsed.lineItems).toHaveLength(1);
    expect(parsed.lineItems?.[0].unitPrice).toBe(185);
  });
});

describe("batch caps and routine schedule", () => {
  it("rejects chat batch uploads exceeding 10 files", () => {
    const file = {
      fileName: "r.jpg",
      mimeType: "image/jpeg" as const,
      dataBase64: "a".repeat(32),
    };
    expect(
      ReceiptBatchUploadRequestSchema.safeParse({
        files: Array.from({length: 10}, () => file),
      }).success
    ).toBe(true);
    expect(
      ReceiptBatchUploadRequestSchema.safeParse({
        files: Array.from({length: 11}, () => file),
      }).success
    ).toBe(false);
  });

  it("evaluates weekly routine due time in Asia/Jerusalem", () => {
    // 2026-12-20 is Sunday (weekday 0), 07:02 UTC == 09:02 IST
    const sunday0902Ist = Date.UTC(2026, 11, 20, 7, 2, 0);
    expect(
      isReceiptRoutineDue(
        {
          receiptRoutineEnabled: true,
          receiptRoutineFrequency: "weekly",
          receiptRoutineDay: 0,
          receiptRoutineTime: "09:00",
          receiptLastSyncMs: null,
        },
        sunday0902Ist
      )
    ).toBe(true);

    // Wrong weekday (Monday = 1)
    expect(
      isReceiptRoutineDue(
        {
          receiptRoutineEnabled: true,
          receiptRoutineFrequency: "weekly",
          receiptRoutineDay: 1,
          receiptRoutineTime: "09:00",
        },
        sunday0902Ist
      )
    ).toBe(false);

    // Already ran within the last hour
    expect(
      isReceiptRoutineDue(
        {
          receiptRoutineEnabled: true,
          receiptRoutineFrequency: "weekly",
          receiptRoutineDay: 0,
          receiptRoutineTime: "09:00",
          receiptLastSyncMs: sunday0902Ist - 60_000,
        },
        sunday0902Ist
      )
    ).toBe(false);
  });
});
