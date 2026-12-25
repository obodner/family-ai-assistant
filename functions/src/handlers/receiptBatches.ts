import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  ApproveReceiptBatchRequestSchema,
  EphemeralAttachmentDoc,
  ExtractedReceipt,
  GoogleOAuthSecret,
  PushSubscriptionDoc,
  ReceiptBatchDoc,
  ReceiptBatchItem,
  ReceiptBatchUploadRequestSchema,
  ReceiptSyncRunDoc,
  SessionMessage,
  UserDriveFileDoc,
  UserPreferences,
} from "../types/schema.js";
import {
  extractReceiptFromAttachment,
  ReceiptExtractInput,
} from "../services/receiptExtractor.js";
import {
  recordApprovedReceiptInWatchdog,
  runWatchdogCheckForReceipt,
} from "../services/watchdogService.js";
import {
  checkLedgerDuplicate,
  computeContentHash,
  summarizeBatchItems,
  writeLedgerEntry,
} from "../utils/receiptLedger.js";
import {
  extractYearFromDate,
  sanitizeSheetCellValue,
} from "../utils/expenseCategories.js";
import {logAction} from "../utils/auditLog.js";
import {
  buildUsageAuditFields,
  mergeTokenUsage,
  TokenUsage,
} from "../utils/costCalculator.js";
import {recordMonthlyUsageAndCheckAlerts} from "../utils/budgetTracker.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  ensureExpensesYearFolder,
  inspectExpensesSheet,
  resolveDriveAccessToken,
  uploadReceiptToDrive,
} from "./drive.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";

export const MAX_CHAT_BATCH_FILES = 10;
export const MAX_ROUTINE_BATCH_FILES = 25;
const EXTRACTION_CONCURRENCY = 3;
const CHAT_BATCH_TTL_MS = 24 * 60 * 60 * 1000;
const ROUTINE_BATCH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const CHUNK_SIZE_CHARS = 700_000;
const MAX_LOCAL_SYNC_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface ReceiptBatchTaskPayload {
  userId: string;
  batchId: string;
}

export interface ReceiptBatchApiDeps extends MagicLinkDeps {
  db: Firestore;
  projectId: string;
  clientId: string;
  clientSecret: string;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
  enqueueReceiptBatch?: (payload: ReceiptBatchTaskPayload) => Promise<void>;
  extractReceipt?: (input: ReceiptExtractInput) => Promise<ExtractedReceipt>;
  sendWebPush?: (sub: PushSubscriptionDoc, payload: string) => Promise<void>;
}

/**
 * Splits a base64 string into Firestore-safe chunks and writes the ephemeral
 * attachment doc with a TTL expiration timestamp.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {object} file File payload.
 * @param {string} batchId Associated batch ID.
 * @param {number} ttlMs TTL in milliseconds.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<string>} Created attachmentId.
 */
async function stageEphemeralAttachment(
  db: Firestore,
  userId: string,
  file: {fileName: string; mimeType: string; dataBase64: string},
  batchId: string,
  ttlMs: number,
  nowMs: number
): Promise<string> {
  const attRef = db.collection("ephemeral_attachments").doc();
  const expiresAt = Timestamp.fromMillis(nowMs + ttlMs);
  const b64 = file.dataBase64;
  const approxBytes = Math.floor((b64.length * 3) / 4);

  if (b64.length <= CHUNK_SIZE_CHARS) {
    const doc: EphemeralAttachmentDoc = {
      userId,
      mimeType: file.mimeType,
      byteSize: approxBytes,
      dataBase64: b64,
      chunkCount: 0,
      heldForPendingAction: true,
      pendingActionId: batchId,
      createdAt: Timestamp.fromMillis(nowMs),
      expiresAt,
    };
    await attRef.set(doc);
    return attRef.id;
  }

  const chunks: string[] = [];
  for (let i = 0; i < b64.length; i += CHUNK_SIZE_CHARS) {
    chunks.push(b64.slice(i, i + CHUNK_SIZE_CHARS));
  }
  const doc: EphemeralAttachmentDoc = {
    userId,
    mimeType: file.mimeType,
    dataBase64: "",
    byteSize: approxBytes,
    chunkCount: chunks.length,
    heldForPendingAction: true,
    pendingActionId: batchId,
    createdAt: Timestamp.fromMillis(nowMs),
    expiresAt,
  };
  await attRef.set(doc);
  const batch = db.batch();
  chunks.forEach((data, idx) => {
    batch.set(attRef.collection("chunks").doc(String(idx)), {data});
  });
  await batch.commit();
  return attRef.id;
}

/**
 * Loads raw base64 data from an ephemeral_attachments document (with chunks).
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId for ownership check.
 * @param {string} attachmentId Attachment ID.
 * @return {Promise<object>} Mime type and base64 payload.
 */
async function loadEphemeralAttachmentData(
  db: Firestore,
  userId: string,
  attachmentId: string
): Promise<{mimeType: string; fileName: string; dataBase64: string}> {
  const attRef = db.collection("ephemeral_attachments").doc(attachmentId);
  const snap = await attRef.get();
  if (!snap.exists) {
    throw new Error("RECEIPT_ATTACHMENT_EXPIRED");
  }
  const data = snap.data() as EphemeralAttachmentDoc;
  if (data.userId !== userId) {
    throw new Error("RECEIPT_ATTACHMENT_FORBIDDEN");
  }
  let dataBase64 = data.dataBase64 ?? "";
  const chunkCount = data.chunkCount ?? 0;
  if (chunkCount > 0) {
    const chunkSnaps = await Promise.all(
      Array.from({length: chunkCount}, (_, idx) =>
        attRef.collection("chunks").doc(String(idx)).get()
      )
    );
    dataBase64 = chunkSnaps
      .map((s) => (s.data()?.data as string | undefined) ?? "")
      .join("");
  }
  if (!dataBase64) {
    throw new Error("RECEIPT_ATTACHMENT_EMPTY");
  }
  return {
    mimeType: data.mimeType,
    fileName: "receipt",
    dataBase64,
  };
}

/**
 * Deletes an ephemeral attachment document and all of its chunk subdocuments.
 * @param {Firestore} db Firestore instance.
 * @param {string} attachmentId Attachment ID.
 * @return {Promise<void>}
 */
async function deleteEphemeralAttachment(
  db: Firestore,
  attachmentId: string
): Promise<void> {
  const attRef = db.collection("ephemeral_attachments").doc(attachmentId);
  const chunksSnap = await attRef.collection("chunks").get();
  if (!chunksSnap.empty) {
    const batch = db.batch();
    for (const doc of chunksSnap.docs) {
      batch.delete(doc.ref);
    }
    await batch.commit();
  }
  await attRef.delete();
}

/**
 * Sends a Web Push notification to all registered devices for a user.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} userId User ID.
 * @param {string} title Notification title.
 * @param {string} body Notification body.
 * @return {Promise<void>}
 */
async function notifyUserPush(
  deps: ReceiptBatchApiDeps,
  userId: string,
  title: string,
  body: string
): Promise<void> {
  if (!deps.sendWebPush) return;
  try {
    const subsSnap = await deps.db
      .collection("users")
      .doc(userId)
      .collection("push_subscriptions")
      .get();
    const payload = JSON.stringify({title, body, url: "/"});
    await Promise.all(
      subsSnap.docs.map(async (d) => {
        try {
          await deps.sendWebPush?.(d.data() as PushSubscriptionDoc, payload);
        } catch (err) {
          logger.warn("Push notification failed", sanitizeError(err));
        }
      })
    );
  } catch (err) {
    logger.warn("Failed loading push subscriptions", sanitizeError(err));
  }
}

/**
 * Runs bounded-concurrency async mapping over an array.
 * @param {T[]} list Input items.
 * @param {number} concurrency Max concurrent workers.
 * @param {Function} fn Worker function.
 * @return {Promise<void>}
 */
async function runWithConcurrency<T>(
  list: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<void>
): Promise<void> {
  let nextIdx = 0;
  const workers = Array.from(
    {length: Math.min(concurrency, list.length)},
    async () => {
      while (nextIdx < list.length) {
        const idx = nextIdx++;
        await fn(list[idx], idx);
      }
    }
  );
  await Promise.all(workers);
}

/**
 * Processes a staged receipt batch: extracts structured data per item with
 * bounded concurrency, runs ledger dedup checks, and marks the batch ready
 * for unified human approval.
 *
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {ReceiptBatchTaskPayload} payload Batch job payload.
 * @return {Promise<ReceiptBatchDoc | null>} Updated batch doc.
 */
export async function processReceiptBatch(
  deps: ReceiptBatchApiDeps,
  payload: ReceiptBatchTaskPayload
): Promise<ReceiptBatchDoc | null> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const batchRef = deps.db
    .collection("users")
    .doc(payload.userId)
    .collection("receipt_batches")
    .doc(payload.batchId);

  const snap = await batchRef.get();
  if (!snap.exists) return null;
  const batchDoc = snap.data() as ReceiptBatchDoc;
  if (batchDoc.status !== "extracting") return batchDoc;

  const prefSnap = await deps.db
    .collection("users")
    .doc(payload.userId)
    .collection("config")
    .doc("preferences")
    .get();
  const prefs =
    (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const watchdogOn = prefs.watchdogEnabled !== false;

  const extractor = deps.extractReceipt ?? extractReceiptFromAttachment;
  const items: ReceiptBatchItem[] = [...batchDoc.items];
  let batchUsage: TokenUsage | undefined;
  let lastModelUsed = "gemini-3.5-flash-lite";

  await runWithConcurrency(
    items,
    EXTRACTION_CONCURRENCY,
    async (item, idx) => {
      try {
        // 1. Pre-extraction duplicate check by file hash / Drive ID
        const preDup = await checkLedgerDuplicate(deps.db, payload.userId, {
          contentHash: item.contentHash,
          driveFileId: item.driveFileId,
        });

        let dataBase64 = "";
        let mimeType = item.mimeType;
        if (item.attachmentId) {
          const loaded = await loadEphemeralAttachmentData(
            deps.db,
            payload.userId,
            item.attachmentId
          );
          dataBase64 = loaded.dataBase64;
          mimeType = loaded.mimeType;
        }

        if (!dataBase64) {
          items[idx] = {
            ...item,
            status: "error",
            checked: false,
            errorReason: "תוכן הקובץ אינו זמין",
          };
          return;
        }

        const EXTRACT_TIMEOUT_MS = 45_000;
        const extracted = await Promise.race([
          extractor({
            projectId: deps.projectId,
            fileName: item.originalFileName,
            mimeType,
            dataBase64,
            nowMs,
            onUsage: (u, m) => {
              batchUsage = batchUsage ? mergeTokenUsage(batchUsage, u) : u;
              lastModelUsed = m;
            },
          }),
          new Promise<never>((_, reject) =>
            setTimeout(
              () => reject(new Error("EXTRACTION_TIMEOUT")),
              EXTRACT_TIMEOUT_MS
            )
          ),
        ]);

        // 2. Post-extraction duplicate check by vendor + invoice number
        const postDup = preDup.isDuplicate ?
          preDup :
          await checkLedgerDuplicate(deps.db, payload.userId, {
            vendor: extracted.vendor,
            invoiceNumber: extracted.invoiceNumber,
            amount: extracted.amount,
          });

        let watchdogReport;
        if (watchdogOn && extracted.isFinancialReceipt) {
          try {
            watchdogReport = await runWatchdogCheckForReceipt(
              deps.db,
              payload.userId,
              extracted,
              prefs,
              {
                isDuplicate: postDup.isDuplicate,
                duplicateReason: postDup.reason,
              }
            );
          } catch (wdErr) {
            logger.warn("Watchdog check failed", sanitizeError(wdErr));
          }
        }
        const wdSummary =
          watchdogReport && watchdogReport.status === "alert" ?
            watchdogReport.summaryLine :
            undefined;

        if (postDup.isDuplicate) {
          items[idx] = {
            ...item,
            status: "duplicate",
            checked: false,
            extracted,
            duplicateReason: postDup.reason || "כפילות מול קבלה קודמת",
            duplicateOfLedgerId: postDup.ledgerId,
            ...(watchdogReport ? {watchdogReport} : {}),
            ...(wdSummary ? {watchdogSummary: wdSummary} : {}),
          };
          return;
        }

        const missingCore =
          !extracted.isFinancialReceipt ||
          !extracted.vendor ||
          extracted.amount <= 0 ||
          extracted.confidence < 0.55;

        if (missingCore) {
          items[idx] = {
            ...item,
            status: "needs_review",
            checked: false,
            extracted,
            errorReason: !extracted.isFinancialReceipt ?
              "הקובץ אינו נראה כקבלה/חשבונית — יש לבדוק או לדלג" :
              "חסרים שדות חובה או רמת ביטחון נמוכה — יש להשלים ידנית",
            ...(watchdogReport ? {watchdogReport} : {}),
            ...(wdSummary ? {watchdogSummary: wdSummary} : {}),
          };
          return;
        }

        items[idx] = {
          ...item,
          status: "valid",
          checked: true,
          extracted,
          ...(watchdogReport ? {watchdogReport} : {}),
          ...(wdSummary ? {watchdogSummary: wdSummary} : {}),
        };
      } catch (err) {
        logger.warn("Receipt item extraction failed", sanitizeError(err));
        items[idx] = {
          ...item,
          status: "error",
          checked: false,
          errorReason: "שגיאה בפענוח הקובץ — ניתן לערוך ידנית או לדלג",
        };
      }
    }
  );

  // Respect cancellation if user cancelled while extraction was running
  const latestSnap = await batchRef.get();
  if (
    latestSnap.exists &&
    (latestSnap.data() as ReceiptBatchDoc).status === "cancelled"
  ) {
    return latestSnap.data() as ReceiptBatchDoc;
  }

  const summary = summarizeBatchItems(items);
  const cleanItems = JSON.parse(
    JSON.stringify(items, (_k, v) => (v === undefined ? undefined : v))
  ) as ReceiptBatchItem[];
  const updated: ReceiptBatchDoc = {
    ...batchDoc,
    status: "pending_approval",
    items: cleanItems,
    summary,
    updatedAt: Timestamp.fromMillis(nowMs),
  };

  await batchRef.set(updated);

  if (
    batchDoc.source === "drive_routine" ||
    batchDoc.source === "drive_manual"
  ) {
    await notifyUserPush(
      deps,
      payload.userId,
      "קבלות חדשות ממתינות לאישור",
      `נמצאו ${summary.total} קבלות (${summary.valid} תקינות, ` +
        `${summary.duplicate} כפילויות, ${summary.needsReview} לבדיקה).`
    );
  }

  const usageFields = buildUsageAuditFields(lastModelUsed, batchUsage);
  logAction("receipt_batch.extracted", {
    userId: payload.userId,
    batchId: payload.batchId,
    source: batchDoc.source,
    summary,
    ...usageFields,
  });
  if (batchUsage) {
    await recordMonthlyUsageAndCheckAlerts(deps.db, {
      userId: payload.userId,
      model: lastModelUsed,
      usage: batchUsage,
    }).catch(() => undefined);
  }

  return updated;
}

/**
 * POST /assistant/api/receipts/batch
 * Stages 1–10 receipt files uploaded directly from the user's device.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleCreateReceiptBatch(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const parsed = ReceiptBatchUploadRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: `Invalid batch upload (max ${MAX_CHAT_BATCH_FILES} files)`,
    });
    return;
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const userRef = deps.db.collection("users").doc(session.userId);
  const prefSnap = await userRef.collection("config").doc("preferences").get();
  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};

  const batchRef = userRef.collection("receipt_batches").doc();
  const items: ReceiptBatchItem[] = [];

  for (const file of parsed.data.files) {
    const contentHash = computeContentHash(file.dataBase64);
    const attachmentId = await stageEphemeralAttachment(
      deps.db,
      session.userId,
      file,
      batchRef.id,
      CHAT_BATCH_TTL_MS,
      nowMs
    );
    items.push({
      itemId: crypto.randomUUID(),
      originalFileName: file.fileName,
      mimeType: file.mimeType,
      attachmentId,
      contentHash,
      status: "pending",
      checked: false,
    });
  }

  const batchDoc: ReceiptBatchDoc = {
    batchId: batchRef.id,
    userId: session.userId,
    status: "extracting",
    source: "chat_upload",
    sheetId: prefs.expensesSheetId ?? null,
    sheetName: prefs.expensesSheetName ?? null,
    tabName: prefs.expensesSheetTabName ?? null,
    targetFolderId: prefs.expensesReceiptsFolderId ?? null,
    targetFolderName: prefs.expensesReceiptsFolderName ?? null,
    summary: summarizeBatchItems(items),
    items,
    createdAt: Timestamp.fromMillis(nowMs),
    updatedAt: Timestamp.fromMillis(nowMs),
    expiresAt: Timestamp.fromMillis(nowMs + CHAT_BATCH_TTL_MS),
  };

  await batchRef.set(batchDoc);

  if (deps.enqueueReceiptBatch) {
    await deps.enqueueReceiptBatch({
      userId: session.userId,
      batchId: batchRef.id,
    });
    res.status(202).json({batch: batchDoc});
    return;
  }

  const processed = await processReceiptBatch(deps, {
    userId: session.userId,
    batchId: batchRef.id,
  });
  res.status(200).json({batch: processed ?? batchDoc});
}

/**
 * GET /assistant/api/receipts/batches/pending
 * Returns open batches awaiting extraction or approval.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleListPendingBatches(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_batches")
    .where("status", "in", ["extracting", "pending_approval"])
    .limit(25)
    .get();

  const batches = snap.docs
    .map((d) => d.data() as ReceiptBatchDoc)
    .sort((a, b) => {
      const aMs = a.createdAt?.toMillis ? a.createdAt.toMillis() : 0;
      const bMs = b.createdAt?.toMillis ? b.createdAt.toMillis() : 0;
      return bMs - aMs;
    })
    .slice(0, 10);
  res.status(200).json({batches});
}

/**
 * GET /assistant/api/receipts/batches/pending-count
 * Lightweight pending batch count for the hamburger menu badge.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleGetPendingBatchCount(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_batches")
    .where("status", "in", ["extracting", "pending_approval"])
    .get();

  res.status(200).json({count: snap.size});
}

/**
 * GET /assistant/api/receipts/batches/:batchId
 * Returns a single receipt batch document owned by the signed-in user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} batchId Batch ID.
 * @return {Promise<void>}
 */
export async function handleGetReceiptBatch(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps,
  batchId: string
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_batches")
    .doc(batchId)
    .get();

  if (!snap.exists) {
    res.status(404).json({error: "Not Found"});
    return;
  }
  res.status(200).json({batch: snap.data() as ReceiptBatchDoc});
}

/**
 * GET /assistant/api/receipts/batches/:batchId/items/:itemId/preview
 * Streams the staged attachment (image/PDF) inline for the signed-in owner
 * so they can visually inspect which receipt corresponds to a batch row.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} batchId Batch ID.
 * @param {string} itemId Item ID.
 * @return {Promise<void>}
 */
export async function handlePreviewReceiptBatchItem(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps,
  batchId: string,
  itemId: string
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_batches")
    .doc(batchId)
    .get();
  if (!snap.exists) {
    res.status(404).json({error: "Not Found"});
    return;
  }
  const batch = snap.data() as ReceiptBatchDoc;
  const item = batch.items.find((i) => i.itemId === itemId);
  if (!item) {
    res.status(404).json({error: "Item Not Found"});
    return;
  }
  if (item.driveArchiveUrl) {
    res.redirect(302, item.driveArchiveUrl);
    return;
  }
  if (!item.attachmentId) {
    res.status(404).json({error: "Preview unavailable"});
    return;
  }

  try {
    const loaded = await loadEphemeralAttachmentData(
      deps.db,
      session.userId,
      item.attachmentId
    );
    const buf = Buffer.from(loaded.dataBase64, "base64");
    const safeName = item.originalFileName.replace(/["\r\n]/g, "_");
    res.setHeader("Content-Type", loaded.mimeType);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Content-Disposition", `inline; filename="${safeName}"`);
    res.status(200).send(buf);
  } catch {
    res.status(404).json({error: "Preview expired"});
  }
}

/**
 * POST /assistant/api/receipts/batches/:batchId/approve
 * Approves checked items in a batch idempotently: uploads each file to
 * Drive (`קבלות <invoiceYear>` or custom folder), appends all rows to the
 * Expenses Sheet, records ledger entries, and deletes ephemeral attachments
 * ONLY after verified Drive upload and Sheet append.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} batchId Batch ID.
 * @return {Promise<void>}
 */
export async function handleApproveReceiptBatch(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps,
  batchId: string
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const parsed = ApproveReceiptBatchRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const userRef = deps.db.collection("users").doc(session.userId);
  const batchRef = userRef.collection("receipt_batches").doc(batchId);
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const fetchImpl = deps.fetchImpl ?? fetch;

  // Idempotent lock via Firestore transaction to prevent double-tap duplicates
  let lockedBatch: ReceiptBatchDoc;
  try {
    lockedBatch = await deps.db.runTransaction(async (tx) => {
      const snap = await tx.get(batchRef);
      if (!snap.exists) {
        throw new Error("BATCH_NOT_FOUND");
      }
      const data = snap.data() as ReceiptBatchDoc;
      if (data.status !== "pending_approval") {
        throw new Error(`BATCH_INVALID_STATE:${data.status}`);
      }
      const updated: ReceiptBatchDoc = {
        ...data,
        status: "extracting",
        updatedAt: Timestamp.fromMillis(nowMs),
      };
      tx.set(batchRef, updated);
      return data;
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "";
    if (msg === "BATCH_NOT_FOUND") {
      res.status(404).json({error: "Not Found"});
      return;
    }
    if (msg.startsWith("BATCH_INVALID_STATE:")) {
      res.status(409).json({error: "Batch already processed"});
      return;
    }
    throw err;
  }

  const prefSnap = await userRef.collection("config").doc("preferences").get();
  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const sheetId = lockedBatch.sheetId || prefs.expensesSheetId;
  if (!sheetId) {
    await batchRef.update({
      status: "pending_approval",
      updatedAt: Timestamp.fromMillis(nowMs),
    });
    res.status(400).json({error: "לא נבחר גיליון הוצאות בהגדרות"});
    return;
  }

  const sheetSnap = await userRef.collection("drive_files").doc(sheetId).get();
  if (!sheetSnap.exists) {
    await batchRef.update({
      status: "pending_approval",
      updatedAt: Timestamp.fromMillis(nowMs),
    });
    res.status(400).json({error: "גיליון ההוצאות אינו מורשה ב-Google Drive"});
    return;
  }
  const sheetDoc = sheetSnap.data() as UserDriveFileDoc;

  const {accessToken} = await resolveDriveAccessToken(
    {
      db: deps.db,
      clientId: deps.clientId,
      clientSecret: deps.clientSecret,
      fetchFn: fetchImpl,
    },
    session.userId
  );

  const selectionMap = new Map(
    parsed.data.items.map((entry) => [entry.itemId, entry])
  );
  const inspected = await inspectExpensesSheet(
    accessToken,
    sheetId,
    lockedBatch.tabName || prefs.expensesSheetTabName || undefined,
    fetchImpl
  );

  const yearFolderCache = new Map<
    string,
    {folderId: string; folderName: string}
  >();
  const nextItems: ReceiptBatchItem[] = [];
  const rowsToAppend: Array<Array<string | number>> = [];
  const pendingLedgerWrites: Array<{
    item: ReceiptBatchItem;
    merged: ExtractedReceipt;
    driveArchiveFileId: string;
    driveArchiveUrl: string;
  }> = [];
  const attachmentIdsToDelete: string[] = [];

  for (const item of lockedBatch.items) {
    // Keep already-approved items untouched so they are never re-uploaded
    if (item.status === "approved") {
      nextItems.push(item);
      continue;
    }

    const sel = selectionMap.get(item.itemId);
    if (!sel || !sel.checked) {
      // Preserve unchecked items & their staged attachments for later review
      nextItems.push({...item, checked: false});
      continue;
    }

    const baseExtracted: ExtractedReceipt = item.extracted ?? {
      isFinancialReceipt: true,
      confidence: 1,
      documentType: "receipt",
      expenseGroup: "שונות",
      expenseType: "",
      vendor: "",
      invoiceNumber: "",
      invoiceDate: "",
      amount: 0,
      currency: "₪",
      description: "",
      receiptFileName: item.originalFileName,
    };

    const merged: ExtractedReceipt = {
      ...baseExtracted,
      ...(sel.overrides ?? {}),
    };

    try {
      if (!item.attachmentId) {
        throw new Error("RECEIPT_ATTACHMENT_MISSING");
      }
      const loaded = await loadEphemeralAttachmentData(
        deps.db,
        session.userId,
        item.attachmentId
      );

      let folderId =
        lockedBatch.targetFolderId || prefs.expensesReceiptsFolderId || "";
      if (!folderId) {
        const year = extractYearFromDate(merged.invoiceDate, nowMs);
        let ensured = yearFolderCache.get(year);
        if (!ensured) {
          ensured = await ensureExpensesYearFolder(
            deps.db,
            session.userId,
            accessToken,
            year,
            fetchImpl,
            prefs.driveWorkspaceFolderId
          );
          yearFolderCache.set(year, ensured);
        }
        folderId = ensured.folderId;
      }

      const uploaded = await uploadReceiptToDrive(
        accessToken,
        folderId,
        merged.receiptFileName || item.originalFileName,
        loaded.mimeType,
        loaded.dataBase64,
        fetchImpl
      );

      const safeUrl = uploaded.webViewLink.replace(/"/g, "");
      const safeLabel = sanitizeSheetCellValue(uploaded.name).replace(/"/g, "");
      const imageFormula = `=HYPERLINK("${safeUrl}", "${safeLabel}")`;

      const row = inspected.headers.map((header): string | number => {
        if (header.includes("קבוצת")) {
          return sanitizeSheetCellValue(merged.expenseGroup);
        }
        if (header.includes("סוג")) {
          return sanitizeSheetCellValue(merged.expenseType);
        }
        if (header.includes("ספק")) {
          return sanitizeSheetCellValue(merged.vendor);
        }
        if (header.includes("מספר חשבונית")) {
          return sanitizeSheetCellValue(merged.invoiceNumber);
        }
        if (header.includes("תאריך")) {
          return sanitizeSheetCellValue(merged.invoiceDate);
        }
        if (header.includes("סכום")) {
          return merged.amount;
        }
        if (header.includes("תמונה")) {
          return imageFormula;
        }
        if (header.includes("תאור") || header.includes("תיאור")) {
          return sanitizeSheetCellValue(merged.description);
        }
        return "";
      });

      rowsToAppend.push(row);
      pendingLedgerWrites.push({
        item,
        merged,
        driveArchiveFileId: uploaded.fileId,
        driveArchiveUrl: uploaded.webViewLink,
      });
      nextItems.push({
        ...item,
        checked: true,
        status: "approved",
        extracted: merged,
        driveArchiveUrl: uploaded.webViewLink,
      });
      attachmentIdsToDelete.push(item.attachmentId);
    } catch (err) {
      logger.warn("Batch item Drive upload failed", sanitizeError(err));
      // Keep ephemeral attachment intact for retry on Drive failure
      nextItems.push({
        ...item,
        checked: true,
        status: "error",
        extracted: merged,
        errorReason: "שגיאה בהעלאה ל-Google Drive",
      });
    }
  }

  // Batch append all uploaded rows in one Sheets API call
  if (rowsToAppend.length > 0) {
    const encSheetId = encodeURIComponent(sheetId);
    const appendRange = encodeURIComponent(
      `'${inspected.tabName.replace(/'/g, "''")}'!A1`
    );
    const appendRes = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encSheetId}` +
        `/values/${appendRange}:append` +
        "?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({values: rowsToAppend}),
      }
    );
    if (!appendRes.ok) {
      const errBody = await appendRes.text().catch(() => "");
      logger.error("Batch Sheets append failed", {
        statusCode: appendRes.status,
        reason: errBody.slice(0, 400),
      });
      await batchRef.update({
        status: "pending_approval",
        updatedAt: Timestamp.fromMillis(nowMs),
      });
      res
        .status(502)
        .json({error: "שגיאה בהוספת השורות לגיליון Google Sheets"});
      return;
    }

    await Promise.all(
      pendingLedgerWrites.map((w) =>
        writeLedgerEntry(
          deps.db,
          session.userId,
          {
            batchId,
            contentHash: w.item.contentHash,
            driveFileId: w.item.driveFileId,
            driveArchiveFileId: w.driveArchiveFileId,
            driveArchiveUrl: w.driveArchiveUrl,
            vendor: w.merged.vendor,
            invoiceNumber: w.merged.invoiceNumber,
            invoiceDate: w.merged.invoiceDate,
            amount: w.merged.amount,
            currency: w.merged.currency,
            documentType: w.merged.documentType,
          },
          nowMs
        )
      )
    );

    if (prefs.watchdogEnabled !== false) {
      // Run sequentially so multiple receipts from the same vendor in one
      // batch share the same vendor document & price history baseline.
      for (const w of pendingLedgerWrites) {
        try {
          await recordApprovedReceiptInWatchdog(
            deps.db,
            session.userId,
            w.merged,
            {
              batchId,
              watchdogReport: w.item.watchdogReport,
              nowMs,
            }
          );
        } catch (wdErr) {
          logger.warn("Watchdog history update failed", sanitizeError(wdErr));
        }
      }
    }
  }

  // Verified deletion: delete ephemeral attachments ONLY after Drive + Sheet ok
  await Promise.all(
    attachmentIdsToDelete.map((id) =>
      deleteEphemeralAttachment(deps.db, id).catch(() => undefined)
    )
  );

  const failedCount = nextItems.filter((i) => i.status === "error").length;
  const newlyApprovedCount = pendingLedgerWrites.length;
  const totalApprovedCount =
    (lockedBatch.approvedCount ?? 0) + newlyApprovedCount;
  const remainingItems = nextItems.filter(
    (i) => i.status !== "approved" && i.status !== "skipped"
  );
  const finalStatus =
    remainingItems.length > 0 ? "pending_approval" : "approved";

  const finalDoc: ReceiptBatchDoc = {
    ...lockedBatch,
    status: finalStatus,
    items: nextItems,
    summary: summarizeBatchItems(remainingItems),
    updatedAt: Timestamp.fromMillis(nowMs),
    approvedAt: Timestamp.fromMillis(nowMs),
    approvedCount: totalApprovedCount,
    failedCount,
  };
  await batchRef.set(finalDoc);

  if (newlyApprovedCount > 0) {
    try {
      const currency = pendingLedgerWrites[0]?.merged.currency || "₪";
      const totalSum = pendingLedgerWrites.reduce(
        (acc, w) => acc + (Number(w.merged.amount) || 0),
        0
      );
      const itemLines = pendingLedgerWrites
        .slice(0, 10)
        .map((w) => {
          const v = w.merged.vendor || w.item.originalFileName;
          const amt = Number(w.merged.amount || 0).toFixed(2);
          return `• ${v} — ${w.merged.currency || currency}${amt}`;
        })
        .join("\n");
      const moreLine =
        pendingLedgerWrites.length > 10 ?
          `\n• ועוד ${pendingLedgerWrites.length - 10} קבלות...` :
          "";
      const remainingNote =
        remainingItems.length > 0 ?
          `\n\nנשארו ${remainingItems.length} קבלות ממתינות לאישור באצווה.` :
          "";
      const summaryMsg =
        `✅ נוספו ${newlyApprovedCount} קבלות לגיליון "${sheetDoc.name}" ` +
        `(סה״כ ${currency}${totalSum.toFixed(2)}):\n` +
        `${itemLines}${moreLine}${remainingNote}`;

      const sessionRef = userRef.collection("sessions").doc("active");
      const sSnap = await sessionRef.get();
      const existing = sSnap.exists ?
        ((sSnap.data()?.messages as SessionMessage[] | undefined) ?? []) :
        [];
      const msg: SessionMessage = {
        role: "model",
        content: summaryMsg,
        timestamp: Timestamp.fromMillis(nowMs),
      };
      await sessionRef.set(
        {messages: [...existing, msg].slice(-100)},
        {merge: true}
      );
    } catch (err) {
      logger.warn("Failed appending batch approval chat note", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  logAction("receipt_batch.approved", {
    userId: session.userId,
    batchId,
    approvedCount: newlyApprovedCount,
    failedCount,
  });

  res.status(200).json({
    batch: finalDoc,
    approvedCount: newlyApprovedCount,
    remainingCount: remainingItems.length,
    failedCount,
    sheetName: sheetDoc.name,
    sheetUrl: sheetDoc.webViewLink,
  });
}

/**
 * POST /assistant/api/receipts/batches/:batchId/cancel
 * Cancels a pending batch and deletes staged ephemeral attachments.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} batchId Batch ID.
 * @return {Promise<void>}
 */
export async function handleCancelReceiptBatch(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps,
  batchId: string
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const batchRef = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_batches")
    .doc(batchId);
  const snap = await batchRef.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not Found"});
    return;
  }
  const doc = snap.data() as ReceiptBatchDoc;
  if (doc.status === "approved" || doc.status === "cancelled") {
    res.status(200).json({batch: doc});
    return;
  }

  await Promise.all(
    doc.items
      .filter((i) => i.attachmentId && i.status !== "approved")
      .map((i) =>
        deleteEphemeralAttachment(deps.db, i.attachmentId as string).catch(
          () => undefined
        )
      )
  );

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  await batchRef.update({
    status: "cancelled",
    updatedAt: Timestamp.fromMillis(nowMs),
  });
  res.status(200).json({status: "cancelled", batchId});
}

/**
 * Executes a single Drive folder-sync scan for a user, staging up to
 * MAX_ROUTINE_BATCH_FILES new receipts into a pending batch.
 *
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @param {string} userId User ID.
 * @param {string} trigger Trigger type ("scheduled" | "manual").
 * @return {Promise<ReceiptSyncRunDoc>} Sync run summary document.
 */
export async function executeReceiptFolderSync(
  deps: ReceiptBatchApiDeps,
  userId: string,
  trigger: "scheduled" | "manual"
): Promise<ReceiptSyncRunDoc> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const userRef = deps.db.collection("users").doc(userId);
  const runRef = userRef.collection("receipt_sync_runs").doc();
  const fetchImpl = deps.fetchImpl ?? fetch;

  const baseRun: ReceiptSyncRunDoc = {
    runId: runRef.id,
    trigger,
    startedAt: Timestamp.fromMillis(nowMs),
    scanned: 0,
    queued: 0,
    skippedDuplicate: 0,
    failed: 0,
    batchId: null,
    status: "running",
  };
  await runRef.set(baseRun);

  try {
    const prefSnap = await userRef
      .collection("config")
      .doc("preferences")
      .get();
    const prefs =
      (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
    const folderId =
      prefs.receiptSourceFolderId || prefs.expensesReceiptsFolderId;
    if (!folderId) {
      await userRef.collection("config").doc("preferences").set(
        {receiptLastSyncMs: nowMs},
        {merge: true}
      );
      const done: ReceiptSyncRunDoc = {
        ...baseRun,
        finishedAt: Timestamp.fromMillis(nowMs),
        status: "no_new_files",
        errorMessage: "לא נבחרה תיקיית קבלות מקור",
      };
      await runRef.set(done);
      return done;
    }

    const {accessToken} = await resolveDriveAccessToken(
      {
        db: deps.db,
        clientId: deps.clientId,
        clientSecret: deps.clientSecret,
        fetchFn: fetchImpl,
      },
      userId
    );

    const lookbackStartMs = prefs.receiptLastSyncMs ?
      Math.max(0, prefs.receiptLastSyncMs - MAX_LOCAL_SYNC_LOOKBACK_MS) :
      0;
    const modifiedFilter = lookbackStartMs > 0 ?
      ` and modifiedTime > '${new Date(lookbackStartMs).toISOString()}'` :
      "";
    const q = encodeURIComponent(
      `'${folderId}' in parents and trashed = false and ` +
        "(mimeType contains 'image/' or mimeType = 'application/pdf')" +
        modifiedFilter
    );

    const listRes = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files?q=${q}` +
        `&pageSize=${MAX_ROUTINE_BATCH_FILES}&orderBy=modifiedTime desc` +
        "&fields=files(id,name,mimeType,modifiedTime)",
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (!listRes.ok) {
      throw new Error(`DRIVE_LIST_HTTP_${listRes.status}`);
    }
    const listData = (await listRes.json()) as {
      files?: Array<{id: string; name: string; mimeType: string}>;
    };
    const files = listData.files ?? [];
    let skippedDuplicate = 0;
    let failed = 0;
    const stagedItems: ReceiptBatchItem[] = [];
    const batchRef = userRef.collection("receipt_batches").doc();

    for (const file of files) {
      const preDup = await checkLedgerDuplicate(deps.db, userId, {
        driveFileId: file.id,
      });
      if (preDup.isDuplicate) {
        skippedDuplicate++;
        continue;
      }

      try {
        const dlRes = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(file.id)}?alt=media`,
          {headers: {Authorization: `Bearer ${accessToken}`}}
        );
        if (!dlRes.ok) {
          failed++;
          continue;
        }
        const buf = Buffer.from(await dlRes.arrayBuffer());
        const dataBase64 = buf.toString("base64");
        const contentHash = computeContentHash(dataBase64);
        const hashDup = await checkLedgerDuplicate(deps.db, userId, {
          contentHash,
        });
        if (hashDup.isDuplicate) {
          skippedDuplicate++;
          continue;
        }

        const attachmentId = await stageEphemeralAttachment(
          deps.db,
          userId,
          {fileName: file.name, mimeType: file.mimeType, dataBase64},
          batchRef.id,
          ROUTINE_BATCH_TTL_MS,
          nowMs
        );
        stagedItems.push({
          itemId: crypto.randomUUID(),
          originalFileName: file.name,
          mimeType: file.mimeType,
          attachmentId,
          driveFileId: file.id,
          contentHash,
          status: "pending",
          checked: false,
        });
      } catch {
        failed++;
      }
    }

    if (stagedItems.length === 0) {
      await userRef.collection("config").doc("preferences").set(
        {receiptLastSyncMs: nowMs},
        {merge: true}
      );
      const done: ReceiptSyncRunDoc = {
        ...baseRun,
        finishedAt: Timestamp.fromMillis(nowMs),
        scanned: files.length,
        queued: 0,
        skippedDuplicate,
        failed,
        status: "no_new_files",
      };
      await runRef.set(done);
      return done;
    }

    const batchDoc: ReceiptBatchDoc = {
      batchId: batchRef.id,
      userId,
      status: "extracting",
      source: trigger === "scheduled" ? "drive_routine" : "drive_manual",
      sheetId: prefs.expensesSheetId ?? null,
      sheetName: prefs.expensesSheetName ?? null,
      tabName: prefs.expensesSheetTabName ?? null,
      targetFolderId: prefs.expensesReceiptsFolderId ?? null,
      targetFolderName: prefs.expensesReceiptsFolderName ?? null,
      summary: summarizeBatchItems(stagedItems),
      items: stagedItems,
      createdAt: Timestamp.fromMillis(nowMs),
      updatedAt: Timestamp.fromMillis(nowMs),
      expiresAt: Timestamp.fromMillis(nowMs + ROUTINE_BATCH_TTL_MS),
    };
    await batchRef.set(batchDoc);

    if (deps.enqueueReceiptBatch) {
      await deps.enqueueReceiptBatch({userId, batchId: batchRef.id});
    } else {
      await processReceiptBatch(deps, {userId, batchId: batchRef.id});
    }

    await userRef.collection("config").doc("preferences").set(
      {receiptLastSyncMs: nowMs},
      {merge: true}
    );

    const done: ReceiptSyncRunDoc = {
      ...baseRun,
      finishedAt: Timestamp.fromMillis(nowMs),
      scanned: files.length,
      queued: stagedItems.length,
      skippedDuplicate,
      failed,
      batchId: batchRef.id,
      status: "completed",
    };
    await runRef.set(done);
    return done;
  } catch (err) {
    logger.warn("Receipt folder sync failed", sanitizeError(err));
    const errDoc: ReceiptSyncRunDoc = {
      ...baseRun,
      finishedAt: Timestamp.fromMillis(nowMs),
      status: "error",
      errorMessage: err instanceof Error ? err.message : "SYNC_FAILED",
    };
    await runRef.set(errDoc);
    return errDoc;
  }
}

/**
 * POST /assistant/api/receipts/sync/run
 * Triggers an immediate manual folder sync for the signed-in user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleRunReceiptSyncNow(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const run = await executeReceiptFolderSync(deps, session.userId, "manual");
  res.status(200).json({run});
}

/**
 * GET /assistant/api/receipts/sync/runs
 * Lists the most recent 20 receipt sync runs for the Documents tab.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleListReceiptSyncRuns(
  req: Request,
  res: Response,
  deps: ReceiptBatchApiDeps
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("receipt_sync_runs")
    .orderBy("startedAt", "desc")
    .limit(20)
    .get();

  const runs = snap.docs.map((d) => d.data() as ReceiptSyncRunDoc);
  res.status(200).json({runs});
}

/**
 * Checks whether a user's receipt routine is due at the given UTC timestamp
 * in Asia/Jerusalem timezone.
 *
 * @param {Partial<UserPreferences>} prefs User preferences.
 * @param {number} nowMs Current UTC epoch ms.
 * @return {boolean} True if routine should run now.
 */
export function isReceiptRoutineDue(
  prefs: Partial<UserPreferences>,
  nowMs: number
): boolean {
  if (!prefs.receiptRoutineEnabled) return false;
  if (!prefs.receiptSourceFolderId && !prefs.expensesReceiptsFolderId) {
    return false;
  }
  const freq = prefs.receiptRoutineFrequency || "weekly";
  const timeStr = prefs.receiptRoutineTime || "09:00";
  const [targetH, targetM] = timeStr.split(":").map(Number);

  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Jerusalem",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = Object.fromEntries(
    fmt.formatToParts(new Date(nowMs)).map((p) => [p.type, p.value])
  );
  const dayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const hour = Number(parts.hour) % 24;
  const minute = Number(parts.minute);
  const weekday = dayMap[parts.weekday] ?? 0;
  const dayOfMonth = Number(parts.day);

  const nowMin = hour * 60 + minute;
  const targetMin = targetH * 60 + targetM;
  if (nowMin < targetMin || nowMin >= targetMin + 10) return false;

  if (freq === "weekly" && weekday !== (prefs.receiptRoutineDay ?? 0)) {
    return false;
  }
  if (freq === "monthly" && dayOfMonth !== (prefs.receiptRoutineDay ?? 1)) {
    return false;
  }

  // Avoid running twice within 1 hour
  if (prefs.receiptLastSyncMs && nowMs - prefs.receiptLastSyncMs < 3600_000) {
    return false;
  }
  return true;
}

/**
 * Scheduler tick helper invoked every 5 minutes by routineSchedulerTick.
 * Scans users with `receiptRoutineEnabled === true` and runs due syncs.
 *
 * @param {ReceiptBatchApiDeps} deps Dependencies.
 * @return {Promise<number>} Number of syncs triggered.
 */
export async function runReceiptRoutineSchedulerTick(
  deps: ReceiptBatchApiDeps
): Promise<number> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const usersSnap = await deps.db.collection("users").get();
  let triggered = 0;

  for (const userDoc of usersSnap.docs) {
    const userId = userDoc.id;
    const [prefSnap, secretSnap] = await Promise.all([
      userDoc.ref.collection("config").doc("preferences").get(),
      userDoc.ref.collection("secrets").doc("google_oauth").get(),
    ]);
    if (!prefSnap.exists || !secretSnap.exists) continue;
    const prefs = prefSnap.data() as Partial<UserPreferences>;
    const secret = secretSnap.data() as GoogleOAuthSecret;
    if (secret.needsReconnect) continue;
    if (!isReceiptRoutineDue(prefs, nowMs)) continue;

    await executeReceiptFolderSync(deps, userId, "scheduled");
    triggered++;
  }

  return triggered;
}
