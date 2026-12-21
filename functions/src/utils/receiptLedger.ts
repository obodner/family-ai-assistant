import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {
  ReceiptBatchItem,
  ReceiptBatchSummary,
  ReceiptDocumentType,
  ReceiptLedgerDoc,
} from "../types/schema.js";

/**
 * Computes a SHA-256 hex digest for raw file base64 content.
 * @param {string} dataBase64 Base64-encoded file bytes.
 * @return {string} Lowercase SHA-256 hex digest.
 */
export function computeContentHash(dataBase64: string): string {
  const buf = Buffer.from(dataBase64, "base64");
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Normalizes a vendor name for case-insensitive duplicate matching.
 * @param {string} vendor Raw vendor name.
 * @return {string} Normalized vendor key.
 */
export function normalizeVendorKey(vendor: string): string {
  return (vendor || "")
    .toLowerCase()
    .replace(/['"`״׳.,;:()[\]{}/\\_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Builds a deterministic composite dedup key from vendor, invoice number,
 * and rounded amount (in minor units / agorot).
 * @param {string} vendor Vendor name.
 * @param {string} invoiceNumber Invoice number.
 * @param {number} amount Total amount.
 * @return {string} Composite dedup key (empty if insufficient data).
 */
export function buildCompositeLedgerKey(
  vendor: string,
  invoiceNumber: string,
  amount: number
): string {
  const v = normalizeVendorKey(vendor);
  const inv = (invoiceNumber || "").trim().toLowerCase().replace(/\s+/g, "");
  if (!v) return "";
  const agorot = Math.round((Number.isFinite(amount) ? amount : 0) * 100);
  if (inv) {
    return `${v}|inv:${inv}`;
  }
  if (agorot > 0) {
    return `${v}|amt:${agorot}`;
  }
  return "";
}

export interface LedgerDuplicateCheck {
  isDuplicate: boolean;
  ledgerId?: string;
  reason?: string;
}

/**
 * Checks whether a receipt already exists in users/{userId}/receipt_ledger
 * by contentHash, driveFileId, or composite (vendor + invoiceNumber/amount).
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {object} candidate Candidate receipt identifiers.
 * @return {Promise<LedgerDuplicateCheck>} Duplicate check result.
 */
export async function checkLedgerDuplicate(
  db: Firestore,
  userId: string,
  candidate: {
    contentHash?: string;
    driveFileId?: string;
    vendor?: string;
    invoiceNumber?: string;
    amount?: number;
  }
): Promise<LedgerDuplicateCheck> {
  const col = db.collection("users").doc(userId).collection("receipt_ledger");

  if (candidate.contentHash) {
    const hashSnap = await col
      .where("contentHash", "==", candidate.contentHash)
      .limit(1)
      .get();
    if (!hashSnap.empty) {
      const doc = hashSnap.docs[0].data() as ReceiptLedgerDoc;
      const label = `${doc.vendor || "ספק"} ${doc.invoiceDate || ""}`.trim();
      return {
        isDuplicate: true,
        ledgerId: doc.ledgerId,
        reason: `קובץ זהה כבר נרשם (${label})`,
      };
    }
  }

  if (candidate.driveFileId) {
    const driveSnap = await col
      .where("driveFileId", "==", candidate.driveFileId)
      .limit(1)
      .get();
    if (!driveSnap.empty) {
      const doc = driveSnap.docs[0].data() as ReceiptLedgerDoc;
      const label = `${doc.vendor || "ספק"} ${doc.invoiceDate || ""}`.trim();
      return {
        isDuplicate: true,
        ledgerId: doc.ledgerId,
        reason: `קובץ Drive זה כבר נרשם (${label})`,
      };
    }
  }

  if (candidate.vendor) {
    const compositeKey = buildCompositeLedgerKey(
      candidate.vendor,
      candidate.invoiceNumber || "",
      candidate.amount ?? 0
    );
    if (compositeKey && compositeKey.includes("|inv:")) {
      const compSnap = await col
        .where("compositeKey", "==", compositeKey)
        .limit(1)
        .get();
      if (!compSnap.empty) {
        const doc = compSnap.docs[0].data() as ReceiptLedgerDoc;
        const datePart = doc.invoiceDate ? ` (${doc.invoiceDate})` : "";
        const invNum = doc.invoiceNumber;
        return {
          isDuplicate: true,
          ledgerId: doc.ledgerId,
          reason: `חשבונית #${invNum} מ-${doc.vendor} כבר קיימת${datePart}`,
        };
      }
    }
  }

  return {isDuplicate: false};
}

/**
 * Records an approved receipt into users/{userId}/receipt_ledger.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {object} entry Approved receipt metadata.
 * @param {number} nowMs Epoch ms timestamp.
 * @return {Promise<ReceiptLedgerDoc>} Saved ledger document.
 */
export async function writeLedgerEntry(
  db: Firestore,
  userId: string,
  entry: {
    batchId?: string;
    contentHash: string;
    driveFileId?: string;
    driveArchiveFileId?: string;
    driveArchiveUrl?: string;
    vendor: string;
    invoiceNumber: string;
    invoiceDate: string;
    amount: number;
    currency: string;
    documentType: ReceiptDocumentType;
  },
  nowMs = Date.now()
): Promise<ReceiptLedgerDoc> {
  const ref = db
    .collection("users")
    .doc(userId)
    .collection("receipt_ledger")
    .doc();

  const doc: ReceiptLedgerDoc = {
    ledgerId: ref.id,
    batchId: entry.batchId,
    contentHash: entry.contentHash,
    ...(entry.driveFileId ? {driveFileId: entry.driveFileId} : {}),
    compositeKey: buildCompositeLedgerKey(
      entry.vendor,
      entry.invoiceNumber,
      entry.amount
    ),
    ...(entry.driveArchiveFileId ?
      {driveArchiveFileId: entry.driveArchiveFileId} :
      {}),
    ...(entry.driveArchiveUrl ? {driveArchiveUrl: entry.driveArchiveUrl} : {}),
    vendor: entry.vendor,
    vendorNorm: normalizeVendorKey(entry.vendor),
    invoiceNumber: entry.invoiceNumber,
    invoiceDate: entry.invoiceDate,
    amount: entry.amount,
    currency: entry.currency || "₪",
    documentType: entry.documentType || "receipt",
    approvedAt: Timestamp.fromMillis(nowMs),
  };

  await ref.set(doc);
  return doc;
}

/**
 * Summarizes batch item counts for the unified approval card header.
 * @param {ReceiptBatchItem[]} items Batch items array.
 * @return {ReceiptBatchSummary} Aggregate counts.
 */
export function summarizeBatchItems(
  items: ReceiptBatchItem[]
): ReceiptBatchSummary {
  let valid = 0;
  let duplicate = 0;
  let needsReview = 0;
  let watchdogAlerts = 0;

  for (const item of items) {
    if (item.status === "valid" || item.status === "approved") {
      valid++;
    } else if (item.status === "duplicate") {
      duplicate++;
    } else if (item.status === "needs_review" || item.status === "error") {
      needsReview++;
    }
    if (item.watchdogSummary) {
      watchdogAlerts++;
    }
  }

  return {
    total: items.length,
    valid,
    duplicate,
    needsReview,
    watchdogAlerts,
  };
}
