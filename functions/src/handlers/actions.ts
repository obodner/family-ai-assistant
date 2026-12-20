import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {OAuth2Client} from "google-auth-library";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  AddExpenseReceiptPayloadSchema,
  CompleteTaskPayloadSchema,
  CreateDriveFilePayloadSchema,
  CreateEventPayloadSchema,
  CreateTaskPayloadSchema,
  EphemeralAttachmentDoc,
  FieldProvenanceEntry,
  GoogleOAuthSecret,
  PendingActionDoc,
  PendingActionTool,
  SaveMemoryPayloadSchema,
  SessionMessage,
  UpdateDriveFilePayloadSchema,
  UpdateEventPayloadSchema,
  UpdateTaskPayloadSchema,
  UserPreferences,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {decryptToken, KmsClientLike} from "../utils/kms.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  DRIVE_FILE_SCOPE,
  executeAddExpenseReceipt,
  executeCreateDriveFile,
  executeUpdateDriveFile,
} from "./drive.js";
import {saveUserMemory} from "./memories.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  sha256Hex,
  verifyAllowedOrigin,
} from "./magicLink.js";

const PENDING_ACTION_TTL_MS = 15 * 60 * 1000;
const MAX_OPEN_PENDING_ACTIONS = 5;
export const MAX_DAILY_CALENDAR_INVITES = 15;

/**
 * Enforces a per-user daily cap on external Google Calendar invitations.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {number} inviteCount Number of attendees in this action.
 * @param {number} [nowMs] Current epoch ms.
 * @return {Promise<boolean>} True if within daily quota, false if exceeded.
 */
export async function consumeCalendarInviteQuota(
  db: Firestore,
  userId: string,
  inviteCount: number,
  nowMs: number = Date.now()
): Promise<boolean> {
  if (inviteCount <= 0) return true;
  if (inviteCount > MAX_DAILY_CALENDAR_INVITES) return false;
  const dateKey = new Date(nowMs).toLocaleDateString("en-CA", {
    timeZone: "Asia/Jerusalem",
  });
  const ref = db
    .collection("users")
    .doc(userId)
    .collection("rate_limits")
    .doc("calendar_invites");
  let allowed = false;
  await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const prev = snap.exists ?
      (snap.data() as {dateKey?: string; count?: number}) :
      undefined;
    const currentCount = prev?.dateKey === dateKey ? (prev.count ?? 0) : 0;
    if (currentCount + inviteCount > MAX_DAILY_CALENDAR_INVITES) {
      allowed = false;
      return;
    }
    allowed = true;
    tx.set(
      ref,
      {
        dateKey,
        count: currentCount + inviteCount,
        updatedAt: Timestamp.fromMillis(nowMs),
      },
      {merge: true}
    );
  });
  return allowed;
}

/**
 * Builds a Google Calendar event JSON body and enforces invite quota if needed.
 *
 * @param {ActionDeps} deps Action dependencies.
 * @param {string} userId Owner userId.
 * @param {Record<string, unknown>} payload Validated event payload.
 * @return {Promise<object>} Event body and invite count.
 */
async function prepareCalendarEventBody(
  deps: ActionDeps,
  userId: string,
  payload: Record<string, unknown>
): Promise<{body: Record<string, unknown>; inviteCount: number}> {
  const attendees = Array.isArray(payload.attendees) ?
    (payload.attendees as string[]) :
    [];
  if (attendees.length > 0) {
    const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
    const allowed = await consumeCalendarInviteQuota(
      deps.db,
      userId,
      attendees.length,
      nowMs
    );
    if (!allowed) {
      logAction(
        "calendar.invites.rate_limited",
        {userId, resultCount: attendees.length},
        "warn"
      );
      throw new Error("CALENDAR_INVITE_RATE_LIMITED");
    }
  }
  const body: Record<string, unknown> = {
    ...(payload.title ? {summary: payload.title} : {}),
    ...(payload.startIso ?
      {start: {dateTime: payload.startIso, timeZone: "Asia/Jerusalem"}} :
      {}),
    ...(payload.endIso ?
      {end: {dateTime: payload.endIso, timeZone: "Asia/Jerusalem"}} :
      {}),
    ...(payload.location ? {location: payload.location} : {}),
    ...(attendees.length > 0 ?
      {attendees: attendees.map((email) => ({email}))} :
      {}),
  };
  return {body, inviteCount: attendees.length};
}

export interface ActionDeps extends MagicLinkDeps {
  db: Firestore;
  clientId: string;
  clientSecret: string;
  kmsClient?: KmsClientLike;
  fetchFn?: typeof fetch;
  getAccessToken?: (refreshToken: string) => Promise<string>;
}

/**
 * Produces deterministic canonical JSON for payload hashing.
 * @param {Record<string, unknown>} obj Payload object.
 * @return {string} Canonical JSON string.
 */
export function canonicalJson(obj: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = obj[key];
    }
  }
  return JSON.stringify(sorted);
}

/**
 * Validates an action payload against the strict zod schema for its tool.
 * @param {PendingActionTool} toolName Target tool name.
 * @param {unknown} raw Raw payload.
 * @return {Record<string, unknown> | null} Validated payload or null.
 */
export function validateActionPayload(
  toolName: PendingActionTool,
  raw: unknown
): Record<string, unknown> | null {
  if (toolName === "create_task") {
    const r = CreateTaskPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "complete_task") {
    const r = CompleteTaskPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "update_task") {
    const r = UpdateTaskPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "create_event") {
    const r = CreateEventPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "update_event") {
    const r = UpdateEventPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "save_memory") {
    const r = SaveMemoryPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "create_drive_file") {
    const r = CreateDriveFilePayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "update_drive_file") {
    const r = UpdateDriveFilePayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  if (toolName === "add_expense_receipt") {
    const r = AddExpenseReceiptPayloadSchema.safeParse(raw);
    return r.success ? (r.data as Record<string, unknown>) : null;
  }
  return null;
}

/**
 * Creates a pending_actions/{actionId} document (never executes directly).
 * Enforces max 5 open pending actions per user.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {PendingActionTool} toolName Action tool name.
 * @param {Record<string, unknown>} payload Validated payload.
 * @param {number} nowMs Current epoch ms.
 * @param {object} [traceMeta] Optional Black Box provenance metadata.
 * @return {Promise<string | null>} Created actionId or null if limit reached.
 */
export async function createPendingAction(
  db: Firestore,
  userId: string,
  toolName: PendingActionTool,
  payload: Record<string, unknown>,
  nowMs: number = Date.now(),
  traceMeta?: {
    traceId?: string;
    readExternalData?: boolean;
    fieldProvenance?: Record<string, FieldProvenanceEntry>;
    primarySourceId?: string;
  }
): Promise<string | null> {
  const openSnap = await db
    .collection("pending_actions")
    .where("userId", "==", userId)
    .where("status", "==", "pending")
    .where("expiresAt", ">", Timestamp.fromMillis(nowMs))
    .get();

  if (openSnap.size >= MAX_OPEN_PENDING_ACTIONS) {
    return null;
  }

  const actionId = crypto.randomUUID();
  const docData: PendingActionDoc = {
    userId,
    toolName,
    payload,
    payloadHash: sha256Hex(canonicalJson(payload)),
    status: "pending",
    executionKey: crypto.randomUUID(),
    ...(traceMeta?.traceId ? {traceId: traceMeta.traceId} : {}),
    ...(traceMeta?.readExternalData !== undefined ?
      {readExternalData: traceMeta.readExternalData} :
      {}),
    ...(traceMeta?.fieldProvenance ?
      {fieldProvenance: traceMeta.fieldProvenance} :
      {}),
    ...(traceMeta?.primarySourceId ?
      {primarySourceId: traceMeta.primarySourceId} :
      {}),
    createdAt: Timestamp.fromMillis(nowMs),
    expiresAt: Timestamp.fromMillis(nowMs + PENDING_ACTION_TTL_MS),
  };

  await db.collection("pending_actions").doc(actionId).set(docData);
  logAction("action.proposed", {userId, toolName, actionId});
  return actionId;
}

/**
 * Lists open (non-expired, pending) actions for a user.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Target userId.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<Array<object>>} Open action summaries.
 */
export async function listOpenPendingActions(
  db: Firestore,
  userId: string,
  nowMs: number = Date.now()
): Promise<
  Array<{
    actionId: string;
    toolName: PendingActionTool;
    payload: Record<string, unknown>;
    expiresAtMs: number;
    traceId?: string;
    readExternalData?: boolean;
    fieldProvenance?: Record<string, FieldProvenanceEntry>;
    primarySourceId?: string;
  }>
> {
  const snap = await db
    .collection("pending_actions")
    .where("userId", "==", userId)
    .where("status", "==", "pending")
    .where("expiresAt", ">", Timestamp.fromMillis(nowMs))
    .get();

  return snap.docs.map((d) => {
    const data = d.data() as PendingActionDoc;
    return {
      actionId: d.id,
      toolName: data.toolName,
      payload: data.payload,
      expiresAtMs: data.expiresAt.toMillis(),
      ...(data.traceId ? {traceId: data.traceId} : {}),
      ...(data.readExternalData !== undefined ?
        {readExternalData: data.readExternalData} :
        {}),
      ...(data.fieldProvenance ?
        {fieldProvenance: data.fieldProvenance} :
        {}),
      ...(data.primarySourceId ?
        {primarySourceId: data.primarySourceId} :
        {}),
    };
  });
}

/**
 * Executes a validated, approved action against Google Tasks or Calendar.
 * @param {ActionDeps} deps Dependencies.
 * @param {string} userId Owner userId.
 * @param {PendingActionTool} toolName Action type.
 * @param {Record<string, unknown>} payload Stored payload.
 * @return {Promise<string>} Human-readable Hebrew summary.
 */
async function executeApprovedGoogleWrite(
  deps: ActionDeps,
  userId: string,
  toolName: PendingActionTool,
  payload: Record<string, unknown>
): Promise<string> {
  if (toolName === "save_memory") {
    const saved = await saveUserMemory(
      deps.db,
      userId,
      String(payload.text || ""),
      deps.nowMs ? deps.nowMs() : Date.now()
    );
    return `נשמר בזיכרון האישי: "${saved.text}".`;
  }

  const userRef = deps.db.collection("users").doc(userId);
  const [prefSnap, secretSnap] = await Promise.all([
    userRef.collection("config").doc("preferences").get(),
    userRef.collection("secrets").doc("google_oauth").get(),
  ]);

  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const secret = secretSnap.exists ?
    (secretSnap.data() as GoogleOAuthSecret) :
    null;

  if (!secret || secret.needsReconnect) {
    throw new Error("NEEDS_RECONNECT");
  }

  const isTask =
    toolName === "create_task" ||
    toolName === "update_task" ||
    toolName === "complete_task";
  const isDrive =
    toolName === "create_drive_file" ||
    toolName === "update_drive_file" ||
    toolName === "add_expense_receipt";
  const requiredScope = isDrive ?
    DRIVE_FILE_SCOPE :
    isTask ?
      "https://www.googleapis.com/auth/tasks" :
      "https://www.googleapis.com/auth/calendar.events";
  const levelOk = isDrive ?
    prefs.driveLevel === "act" :
    isTask ?
      prefs.tasksLevel === "act" :
      prefs.calendarLevel === "act";

  if (!levelOk || !secret.scopes.includes(requiredScope as never)) {
    throw new Error("TOOL_NOT_AUTHORIZED");
  }

  const refreshToken = await decryptToken(
    secret.encryptedRefreshToken,
    userId,
    deps.kmsClient
  );

  let accessToken = "";
  if (deps.getAccessToken) {
    accessToken = await deps.getAccessToken(refreshToken);
  } else {
    const client = new OAuth2Client(deps.clientId, deps.clientSecret);
    client.setCredentials({refresh_token: refreshToken});
    const tokenRes = await client.getAccessToken();
    accessToken = tokenRes.token || "";
  }
  if (!accessToken) {
    throw new Error("EMPTY_ACCESS_TOKEN");
  }

  const fetchImpl = deps.fetchFn ?? fetch;
  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  if (toolName === "create_task") {
    const r = await fetchImpl(
      "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          title: payload.title,
          ...(payload.notes ? {notes: payload.notes} : {}),
          ...(payload.dueIso ? {due: payload.dueIso} : {}),
        }),
      }
    );
    if (!r.ok) throw new Error(`TASKS_HTTP_${r.status}`);
    return `המשימה "${String(payload.title)}" נוספה בהצלחה.`;
  }

  if (toolName === "complete_task") {
    const taskId = encodeURIComponent(String(payload.taskId));
    const r = await fetchImpl(
      `https://tasks.googleapis.com/tasks/v1/lists/@default/tasks/${taskId}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({status: "completed"}),
      }
    );
    if (!r.ok) throw new Error(`TASKS_HTTP_${r.status}`);
    return "המשימה סומנה כהושלמה.";
  }

  if (toolName === "update_task") {
    const taskId = encodeURIComponent(String(payload.taskId));
    const r = await fetchImpl(
      `https://tasks.googleapis.com/tasks/v1/lists/@default/tasks/${taskId}`,
      {
        method: "PATCH",
        headers,
        body: JSON.stringify({
          ...(payload.title ? {title: payload.title} : {}),
          ...(payload.notes ? {notes: payload.notes} : {}),
          ...(payload.dueIso ? {due: payload.dueIso} : {}),
        }),
      }
    );
    if (!r.ok) throw new Error(`TASKS_HTTP_${r.status}`);
    return `המשימה "${String(payload.title || "הנבחרת")}" עודכנה בהצלחה.`;
  }

  if (toolName === "create_event") {
    const {body, inviteCount} = await prepareCalendarEventBody(
      deps,
      userId,
      payload
    );
    const sendUpdates = inviteCount > 0 ? "?sendUpdates=all" : "";
    const r = await fetchImpl(
      `https://www.googleapis.com/calendar/v3/calendars/primary/events${sendUpdates}`,
      {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      }
    );
    if (!r.ok) throw new Error(`CALENDAR_HTTP_${r.status}`);
    if (inviteCount > 0) {
      logAction("calendar.invites.sent", {userId, resultCount: inviteCount});
      return (
        `האירוע "${String(payload.title)}" נוסף ליומן ` +
        `והזמנות נשלחו ל-${inviteCount} מוזמנים.`
      );
    }
    return `האירוע "${String(payload.title)}" נוסף ליומן.`;
  }

  if (toolName === "create_drive_file") {
    const created = await executeCreateDriveFile(
      deps.db,
      userId,
      accessToken,
      payload,
      fetchImpl,
      deps.nowMs ? deps.nowMs() : Date.now(),
      prefs.driveWorkspaceFolderId
    );
    return (
      `הקובץ "${created.name}" נוצר בתיקיית TikTak AI Assistant.\n` +
      `פתח ב-Google: ${created.webViewLink}`
    );
  }

  if (toolName === "update_drive_file") {
    const updated = await executeUpdateDriveFile(
      deps.db,
      userId,
      accessToken,
      payload,
      fetchImpl,
      deps.nowMs ? deps.nowMs() : Date.now()
    );
    return (
      `הקובץ "${updated.name}" עודכן בהצלחה.\n` +
      `פתח ב-Google: ${updated.webViewLink}`
    );
  }

  if (toolName === "add_expense_receipt") {
    const saved = await executeAddExpenseReceipt(
      deps.db,
      userId,
      accessToken,
      payload,
      fetchImpl,
      deps.nowMs ? deps.nowMs() : Date.now(),
      prefs.driveWorkspaceFolderId
    );
    return (
      `הקבלה "${saved.receiptName}" נשמרה בתיקייה "${saved.folderName}" ` +
      `ונוספה שורה לגיליון "${saved.sheetName}".\n` +
      `קישור לקבלה: ${saved.receiptUrl}\n` +
      `פתח גיליון: ${saved.sheetUrl}`
    );
  }

  // update_event
  const eventId = encodeURIComponent(String(payload.eventId));
  const {body, inviteCount} = await prepareCalendarEventBody(
    deps,
    userId,
    payload
  );
  const sendUpdates = inviteCount > 0 ? "?sendUpdates=all" : "";
  const r = await fetchImpl(
    "https://www.googleapis.com/calendar/v3/calendars/primary/events/" +
      `${eventId}${sendUpdates}`,
    {
      method: "PATCH",
      headers,
      body: JSON.stringify(body),
    }
  );
  if (!r.ok) throw new Error(`CALENDAR_HTTP_${r.status}`);
  if (inviteCount > 0) {
    logAction("calendar.invites.sent", {userId, resultCount: inviteCount});
    return `האירוע ביומן עודכן ונשלחו הזמנות ל-${inviteCount} מוזמנים.`;
  }
  return "האירוע ביומן עודכן בהצלחה.";
}

/**
 * POST /assistant/api/actions/:actionId/approve
 * Atomically approves and executes a pending action owned by the session user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ActionDeps} deps Dependencies.
 * @param {string} actionId Action ID from route param.
 * @return {Promise<void>}
 */
export async function handleApproveAction(
  req: Request,
  res: Response,
  deps: ActionDeps,
  actionId: string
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

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const actionRef = deps.db.collection("pending_actions").doc(actionId);

  let approvedDoc: PendingActionDoc | null = null;
  let rejectStatus = 0;

  await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(actionRef);
    if (!snap.exists) {
      rejectStatus = 404;
      return;
    }
    const data = snap.data() as PendingActionDoc;
    if (data.userId !== session.userId) {
      rejectStatus = 403;
      return;
    }
    if (data.status !== "pending") {
      rejectStatus = 409;
      return;
    }
    if (data.expiresAt.toMillis() <= nowMs) {
      tx.update(actionRef, {status: "expired"});
      rejectStatus = 410;
      return;
    }
    const expectedHash = sha256Hex(canonicalJson(data.payload));
    if (expectedHash !== data.payloadHash) {
      rejectStatus = 409;
      return;
    }
    tx.update(actionRef, {status: "approved"});
    approvedDoc = data;
  });

  if (!approvedDoc) {
    res.status(rejectStatus || 400).json({error: "Action cannot be approved"});
    return;
  }

  const docData = approvedDoc as PendingActionDoc;
  logAction("action.approved", {
    userId: session.userId,
    toolName: docData.toolName,
    actionId,
  });

  try {
    const summary = await executeApprovedGoogleWrite(
      deps,
      session.userId,
      docData.toolName,
      docData.payload
    );
    await actionRef.update({
      status: "executed",
      executedAt: Timestamp.fromMillis(nowMs),
    });

    // Append confirmation to chat history
    const sessionRef = deps.db
      .collection("users")
      .doc(session.userId)
      .collection("sessions")
      .doc("active");
    const sSnap = await sessionRef.get();
    const existing = sSnap.exists ?
      ((sSnap.data()?.messages as SessionMessage[] | undefined) ?? []) :
      [];
    const msg: SessionMessage = {
      role: "model",
      content: summary,
      timestamp: Timestamp.fromMillis(nowMs),
    };
    await sessionRef.set(
      {messages: [...existing, msg].slice(-100)},
      {merge: true}
    );

    logAction("action.executed", {
      userId: session.userId,
      toolName: docData.toolName,
      actionId,
    });
    res.status(200).json({status: "executed", summary});
  } catch (err) {
    const msg = err instanceof Error ? err.message : "Error";
    if (msg === "TOOL_NOT_AUTHORIZED" || msg === "NEEDS_RECONNECT") {
      res.status(403).json({error: msg});
      return;
    }
    logAction("tool.blocked", {
      userId: session.userId,
      toolName: docData.toolName,
      actionId,
      reason: sanitizeError(err).name,
    }, "warn");
    res.status(502).json({error: "Execution failed"});
  }
}

/**
 * POST /assistant/api/actions/:actionId/reject
 * Rejects a pending action owned by the session user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} actionId Action ID.
 * @return {Promise<void>}
 */
export async function handleRejectAction(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  actionId: string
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

  const ref = deps.db.collection("pending_actions").doc(actionId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }
  const data = snap.data() as PendingActionDoc;
  if (data.userId !== session.userId) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  if (data.status !== "pending") {
    res.status(409).json({error: "Not pending"});
    return;
  }

  await ref.update({status: "rejected"});
  if (
    data.toolName === "add_expense_receipt" &&
    typeof data.payload?.attachmentId === "string"
  ) {
    const attRef = deps.db
      .collection("ephemeral_attachments")
      .doc(data.payload.attachmentId);
    const attSnap = await attRef.get().catch(() => null);
    const attData = attSnap?.exists ?
      (attSnap.data() as EphemeralAttachmentDoc) :
      null;
    const chunkCount = attData?.chunkCount ?? 0;
    const deletes: Promise<unknown>[] = [];
    for (let i = 0; i < chunkCount; i++) {
      deletes.push(
        attRef
          .collection("chunks")
          .doc(String(i))
          .delete()
          .catch(() => undefined)
      );
    }
    deletes.push(attRef.delete().catch(() => undefined));
    await Promise.all(deletes);
  }
  logAction("action.rejected", {
    userId: session.userId,
    toolName: data.toolName,
    actionId,
  });
  res.status(200).json({status: "rejected"});
}

/**
 * POST /assistant/api/actions/:actionId/edit
 * Replaces a pending action with a new edited payload and fresh payloadHash.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} actionId Action ID.
 * @return {Promise<void>}
 */
export async function handleEditAction(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  actionId: string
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

  const ref = deps.db.collection("pending_actions").doc(actionId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }
  const data = snap.data() as PendingActionDoc;
  if (data.userId !== session.userId) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  if (data.status !== "pending") {
    res.status(409).json({error: "Not pending"});
    return;
  }

  const validated = validateActionPayload(data.toolName, req.body);
  if (!validated) {
    res.status(400).json({error: "Invalid payload"});
    return;
  }

  await ref.update({status: "rejected"});
  if (
    data.toolName === "add_expense_receipt" &&
    typeof data.payload?.attachmentId === "string"
  ) {
    const attRef = deps.db
      .collection("ephemeral_attachments")
      .doc(data.payload.attachmentId);
    const attSnap = await attRef.get().catch(() => null);
    const attData = attSnap?.exists ?
      (attSnap.data() as EphemeralAttachmentDoc) :
      null;
    const chunkCount = attData?.chunkCount ?? 0;
    const deletes: Promise<unknown>[] = [];
    for (let i = 0; i < chunkCount; i++) {
      deletes.push(
        attRef
          .collection("chunks")
          .doc(String(i))
          .delete()
          .catch(() => undefined)
      );
    }
    deletes.push(attRef.delete().catch(() => undefined));
    await Promise.all(deletes);
  }
  logAction("action.rejected", {
    userId: session.userId,
    toolName: data.toolName,
    actionId,
    reason: "edited",
  });

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const newActionId = await createPendingAction(
    deps.db,
    session.userId,
    data.toolName,
    validated,
    nowMs
  );
  res.status(200).json({status: "edited", actionId: newActionId});
}
