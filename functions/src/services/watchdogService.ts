import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {
  ExtractedReceipt,
  UserPreferences,
  VendorDoc,
  VendorItemDoc,
  WatchdogCheckResult,
  WatchdogCreditDoc,
  WatchdogCreditStatus,
  WatchdogReportDoc,
} from "../types/schema.js";
import {normalizeVendorKey} from "../utils/receiptLedger.js";
import {
  computeMovingAvg,
  evaluateWatchdogRules,
  matchVendorItemExact,
  normalizeItemName,
} from "../utils/watchdogRules.js";

const MAX_RECENT_PRICES = 10;

/**
 * Builds a deterministic Firestore document ID for a new vendor so concurrent
 * approvals of the same supplier cannot create duplicate vendor documents.
 * @param {string} vendorName Vendor display name.
 * @param {string} [taxId] Optional vendor tax ID (ח.פ./ע.מ.).
 * @return {string} Deterministic vendorId.
 */
function buildDeterministicVendorId(
  vendorName: string,
  taxId?: string | null
): string {
  const cleanTax = (taxId || "").replace(/\D+/g, "").trim();
  if (cleanTax.length >= 6) {
    return `tax_${cleanTax}`;
  }
  const norm = normalizeVendorKey(vendorName);
  const hash = crypto
    .createHash("sha256")
    .update(norm)
    .digest("hex")
    .slice(0, 20);
  return `v_${hash}`;
}

/**
 * Finds an existing vendor document by taxId (ח.פ./ע.מ.) first, falling back
 * to normalized display name.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {string} vendorName Vendor display name.
 * @param {string} [taxId] Optional vendor tax ID.
 * @return {Promise<VendorDoc | null>} Existing vendor or null.
 */
export async function findExistingVendor(
  db: Firestore,
  userId: string,
  vendorName: string,
  taxId?: string | null
): Promise<VendorDoc | null> {
  const col = db.collection("users").doc(userId).collection("vendors");
  const cleanTax = (taxId || "").replace(/\D+/g, "").trim();
  if (cleanTax.length >= 6) {
    const byTax = await col.where("taxId", "==", cleanTax).limit(1).get();
    if (!byTax.empty) return byTax.docs[0].data() as VendorDoc;
  }

  const norm = normalizeVendorKey(vendorName);
  if (!norm) return null;
  const byName = await col.where("normalizedName", "==", norm).limit(1).get();
  if (!byName.empty) return byName.docs[0].data() as VendorDoc;
  return null;
}

/**
 * Lists open credit notes (optionally filtered by vendorId).
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {string} [vendorId] Optional vendor ID filter.
 * @return {Promise<WatchdogCreditDoc[]>} Open credit note documents.
 */
export async function listOpenWatchdogCredits(
  db: Firestore,
  userId: string,
  vendorId?: string
): Promise<WatchdogCreditDoc[]> {
  const col = db.collection("users").doc(userId).collection("watchdog_credits");
  const snap = await col.where("status", "==", "open").limit(100).get();
  const docs = snap.docs.map((d) => d.data() as WatchdogCreditDoc);
  return vendorId ? docs.filter((c) => c.vendorId === vendorId) : docs;
}

/**
 * Runs deterministic Watchdog checks for an extracted receipt BEFORE approval
 * without mutating historical price baselines.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {ExtractedReceipt} extracted Extracted receipt data.
 * @param {Partial<UserPreferences>} prefs User Watchdog threshold preferences.
 * @param {object} [opts] Optional duplicate context.
 * @return {Promise<WatchdogCheckResult>} Evaluation result.
 */
export async function runWatchdogCheckForReceipt(
  db: Firestore,
  userId: string,
  extracted: ExtractedReceipt,
  prefs: Partial<UserPreferences>,
  opts?: {isDuplicate?: boolean; duplicateReason?: string}
): Promise<WatchdogCheckResult> {
  const vendor = await findExistingVendor(
    db,
    userId,
    extracted.vendor,
    extracted.vendorTaxId
  );

  let existingItems: VendorItemDoc[] = [];
  let openCredits: WatchdogCreditDoc[] = [];
  if (vendor) {
    const [itemsSnap, credits] = await Promise.all([
      db
        .collection("users")
        .doc(userId)
        .collection("vendors")
        .doc(vendor.vendorId)
        .collection("items")
        .limit(250)
        .get(),
      listOpenWatchdogCredits(db, userId, vendor.vendorId),
    ]);
    existingItems = itemsSnap.docs.map((d) => d.data() as VendorItemDoc);
    openCredits = credits;
  }

  return evaluateWatchdogRules({
    extracted,
    isNewVendor: !vendor,
    existingItems,
    openCredits,
    isDuplicate: opts?.isDuplicate,
    duplicateReason: opts?.duplicateReason,
    thresholds: {
      driftPct: prefs.watchdogDriftPct,
      driftAbs: prefs.watchdogDriftAbs,
      vatRate: prefs.watchdogVatRate,
    },
  });
}

/**
 * Records an APPROVED receipt into the Watchdog vendor/item price history,
 * saves open credit notes, and stores the Watchdog report.
 * Must NEVER be called for unapproved or cancelled receipts.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {ExtractedReceipt} extracted Approved receipt data.
 * @param {object} opts Context (batchId, watchdogReport, nowMs).
 * @return {Promise<void>}
 */
export async function recordApprovedReceiptInWatchdog(
  db: Firestore,
  userId: string,
  extracted: ExtractedReceipt,
  opts: {
    batchId?: string;
    watchdogReport?: WatchdogCheckResult;
    nowMs?: number;
  }
): Promise<void> {
  const nowMs = opts.nowMs ?? Date.now();
  const vendorName = (extracted.vendor || "").trim();
  if (!vendorName) return;

  const userRef = db.collection("users").doc(userId);
  const existing = await findExistingVendor(
    db,
    userId,
    vendorName,
    extracted.vendorTaxId
  );

  let vendorId: string;
  if (existing) {
    vendorId = existing.vendorId;
    await userRef
      .collection("vendors")
      .doc(vendorId)
      .set(
        {
          invoiceCount: (existing.invoiceCount || 0) + 1,
          lastInvoiceAt: Timestamp.fromMillis(nowMs),
          ...(extracted.vendorTaxId && !existing.taxId ?
            {taxId: extracted.vendorTaxId.replace(/\D+/g, "")} :
            {}),
        },
        {merge: true}
      );
  } else {
    const cleanTax = (extracted.vendorTaxId || "").replace(/\D+/g, "").trim();
    vendorId = buildDeterministicVendorId(vendorName, cleanTax);
    const vRef = userRef.collection("vendors").doc(vendorId);
    const vendorDoc: VendorDoc = {
      vendorId,
      displayName: vendorName,
      normalizedName: normalizeVendorKey(vendorName),
      ...(cleanTax.length >= 6 ? {taxId: cleanTax} : {}),
      defaultCurrency: extracted.currency || "₪",
      invoiceCount: 1,
      createdAt: Timestamp.fromMillis(nowMs),
      lastInvoiceAt: Timestamp.fromMillis(nowMs),
    };
    await vRef.set(vendorDoc, {merge: true});
  }

  // Record credit notes as open credits for future invoices
  if (extracted.documentType === "credit_note" && extracted.amount > 0) {
    const cRef = userRef.collection("watchdog_credits").doc();
    const creditDoc: WatchdogCreditDoc = {
      creditId: cRef.id,
      vendorId,
      vendorName,
      invoiceNumber: extracted.invoiceNumber || "N/A",
      amount: Math.abs(extracted.amount),
      currency: extracted.currency || "₪",
      issuedDate: extracted.invoiceDate || "",
      status: "open",
      createdAt: Timestamp.fromMillis(nowMs),
    };
    await cRef.set(creditDoc);
  } else if (
    Array.isArray(extracted.lineItems) &&
    extracted.lineItems.length > 0
  ) {
    // Update per-vendor item price history (never pollute with credit notes)
    const itemsCol = userRef
      .collection("vendors")
      .doc(vendorId)
      .collection("items");
    const existingSnap = await itemsCol.limit(250).get();
    const existingItems = existingSnap.docs.map(
      (d) => d.data() as VendorItemDoc
    );

    for (const line of extracted.lineItems) {
      const unitPrice = Number(line.unitPrice) || 0;
      if (unitPrice <= 0) continue;
      const norm = normalizeItemName(line.rawName);
      if (!norm) continue;

      const matched = matchVendorItemExact(line.rawName, existingItems);
      const pricePoint = {
        invoiceNumber: extracted.invoiceNumber || "",
        date: extracted.invoiceDate || "",
        unitPrice,
        qty: Number(line.qty) || 1,
      };

      if (matched) {
        const recentPrices = [...(matched.recentPrices || []), pricePoint]
          .slice(-MAX_RECENT_PRICES);
        const avgUnitPrice = computeMovingAvg(
          recentPrices.map((p) => p.unitPrice)
        );
        const aliases = matched.aliases.includes(line.rawName) ?
          matched.aliases :
          [...matched.aliases, line.rawName].slice(-20);
        await itemsCol.doc(matched.itemId).set(
          {
            aliases,
            lastUnitPrice: unitPrice,
            lastInvoiceDate: extracted.invoiceDate || matched.lastInvoiceDate,
            avgUnitPrice,
            recentPrices,
            updatedAt: Timestamp.fromMillis(nowMs),
          },
          {merge: true}
        );
      } else {
        const newRef = itemsCol.doc();
        const itemDoc: VendorItemDoc = {
          itemId: newRef.id,
          canonicalName: line.rawName,
          normalizedName: norm,
          aliases: [line.rawName],
          unit: line.unit || "",
          lastUnitPrice: unitPrice,
          lastInvoiceDate: extracted.invoiceDate || "",
          avgUnitPrice: unitPrice,
          recentPrices: [pricePoint],
          updatedAt: Timestamp.fromMillis(nowMs),
        };
        await newRef.set(itemDoc);
        existingItems.push(itemDoc);
      }
    }
  }

  // Persist audit report if provided
  if (opts.watchdogReport) {
    const rRef = userRef.collection("watchdog_reports").doc();
    const reportDoc: WatchdogReportDoc = {
      ...opts.watchdogReport,
      reportId: rRef.id,
      ...(opts.batchId ? {batchId: opts.batchId} : {}),
      vendorId,
      createdAt: Timestamp.fromMillis(nowMs),
    };
    await rRef.set(reportDoc);
  }
}

/**
 * Updates a Watchdog credit note status ("open" | "applied" | "dismissed").
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {string} creditId Credit document ID.
 * @param {WatchdogCreditStatus} status New status.
 * @param {string} [appliedToInvoiceId] Optional invoice number applied to.
 * @return {Promise<boolean>} True if credit existed and was updated.
 */
export async function updateWatchdogCreditStatus(
  db: Firestore,
  userId: string,
  creditId: string,
  status: WatchdogCreditStatus,
  appliedToInvoiceId?: string
): Promise<boolean> {
  const ref = db
    .collection("users")
    .doc(userId)
    .collection("watchdog_credits")
    .doc(creditId);
  const snap = await ref.get();
  if (!snap.exists) return false;
  await ref.update({
    status,
    ...(appliedToInvoiceId ? {appliedToInvoiceId} : {}),
  });
  return true;
}
