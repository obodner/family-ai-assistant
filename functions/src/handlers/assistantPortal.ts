import express, {Request as ExpressRequest, Response} from "express";
import {getApps, initializeApp} from "firebase-admin/app";
import {Firestore, getFirestore} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {onDocumentUpdated} from "firebase-functions/v2/firestore";
import {onRequest, Request} from "firebase-functions/v2/https";
import {onSchedule} from "firebase-functions/v2/scheduler";
import {onTaskDispatched} from "firebase-functions/v2/tasks";
import {getFunctions} from "firebase-admin/functions";
import {
  Family,
  GoogleOAuthSecret,
  UpdatePreferencesRequestSchema,
  UserDriveFileDoc,
  UserPreferences,
  UserProfile,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  GoogleSignInDeps,
  handleGoogleSignIn,
  handleLogout,
  handleLogoutAll,
  handleVerifyMagicLink,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";
import {
  ActionDeps,
  handleApproveAction,
  handleEditAction,
  handleRejectAction,
} from "./actions.js";
import {
  ChatDeps,
  handleChatCancel,
  handleChatClear,
  handleChatHistoryGet,
  handleChatPost,
  handlePushSubscribe,
  processAssistantTurn,
  sendDefaultWebPush,
  TurnTaskPayload,
} from "./chat.js";
import {
  handleDeleteDocument,
  handleGetDocument,
  handleListDocuments,
  handleRejectResearchJob,
  handleStartResearchJob,
  handleUpdateDocument,
  processResearchJob,
  ResearchApiDeps,
  ResearchTaskPayload,
} from "./research.js";
import {
  handleCreateMemories,
  handleDeleteAllMemories,
  handleDeleteMemory,
  handleListMemories,
  handleUpdateMemory,
  purgeAllUserMemories,
} from "./memories.js";
import {
  handleDeleteRoutine,
  handleListRoutines,
  handleRunRoutineNow,
  handleUpdateRoutine,
  processRoutineRun,
  RoutineApiDeps,
  RoutineTaskPayload,
  runRoutineSchedulerTick,
} from "./routines.js";
import {
  handleAcknowledgeSpaceRecord,
  handleAddSpaceRecord,
  handleCreateSpace,
  handleDeleteSpace,
  handleListSpaceRecords,
  handleListSpaces,
  handleResolveSpacePriceChange,
  handleSetSpacePaused,
  handleSetSpaceRecordStatus,
  handleUpdateSpace,
  handleUpdateSpaceRecord,
} from "./spaces.js";
import {
  ensureDefaultSubscriptionsSpace,
  handleGetSubscriptionsStatus,
  handleOptInSubscriptionsRoutine,
  handleStartSubscriptionsScan,
  processSubscriptionSyncJob,
  runDailySubscriptionsDateCheck,
  SubscriptionSyncTaskPayload,
} from "./subscriptionsSpace.js";
import {
  handleListUserFamilies,
  handlePromoteRoutineConfirm,
  handlePromoteRoutinePreview,
} from "./spacePromote.js";
import {handleVoiceTranscribe, VoiceDeps} from "./voice.js";
import {
  handleGetTrace,
  handleGetTraceSourcePreview,
  TraceApiDeps,
} from "./traces.js";
import {
  DRIVE_FILE_SCOPE,
  DriveApiDeps,
  handleAttachDriveFiles,
  handleCreateExpensesSheet,
  handleGetDrivePickerToken,
  handleListDriveFiles,
  handleRemoveDriveFile,
  handleSetExpensesFolder,
} from "./drive.js";
import {
  buildGoogleOAuthClient,
  disconnectUserGoogleAccount,
  handleOAuthCallback,
  handleOAuthDisconnect,
  handleOAuthStart,
  OAuthDeps,
} from "./oauth.js";
import {
  handleApproveReceiptBatch,
  handleCancelReceiptBatch,
  handleCreateReceiptBatch,
  handleGetPendingBatchCount,
  handleGetReceiptBatch,
  handleListPendingBatches,
  handleListReceiptSyncRuns,
  handlePreviewReceiptBatchItem,
  handleRunReceiptSyncNow,
  processReceiptBatch,
  ReceiptBatchApiDeps,
  ReceiptBatchTaskPayload,
  runReceiptRoutineSchedulerTick,
} from "./receiptBatches.js";
import {
  handleListWatchdogCredits,
  handleUpdateWatchdogCreditStatus,
  handleWatchdogDisputeDraft,
  WatchdogApiDeps,
} from "./watchdog.js";
import {
  GmailResearchApiDeps,
  GmailResearchTaskPayload,
  handleCancelGmailResearchJob,
  handleListOpenGmailResearchJobs,
  handleStartGmailResearchJob,
  processGmailResearchJob,
} from "./gmailResearch.js";

export const googleOAuthClientId = defineSecret("GOOGLE_OAUTH_CLIENT_ID");
export const googleOAuthClientSecret = defineSecret(
  "GOOGLE_OAUTH_CLIENT_SECRET"
);
export const vapidPrivateKey = defineSecret("VAPID_PRIVATE_KEY");

const DEFAULT_REDIRECT_URI =
  "https://assistant.mytiktak.com/assistant/oauth/callback";

/**
 * Ensures Firebase Admin is initialized once and returns Firestore instance.
 * @return {Firestore} Initialized Firestore client.
 */
function getDefaultFirestore(): Firestore {
  if (getApps().length === 0) {
    initializeApp();
  }
  return getFirestore();
}

/**
 * Masks an E.164 phone number, keeping only the last 4 digits.
 * @param {string} phoneE164 E.164 phone number.
 * @return {string} Masked phone string.
 */
export function maskPhone(phoneE164: string): string {
  if (phoneE164.length <= 4) {
    return "****";
  }
  return `***-${phoneE164.slice(-4)}`;
}

/**
 * GET /assistant/api/preferences
 * Returns the signed-in user's identity summary, Google connection status,
 * granted scopes, and preference toggles.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleGetPreferences(
  req: Request,
  res: Response,
  deps: MagicLinkDeps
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

  const userRef = deps.db.collection("users").doc(session.userId);
  const [userSnap, prefSnap, secretSnap] = await Promise.all([
    userRef.get(),
    userRef.collection("config").doc("preferences").get(),
    userRef.collection("secrets").doc("google_oauth").get(),
  ]);

  if (!userSnap.exists) {
    res.status(404).json({error: "User not found"});
    return;
  }

  const profile = userSnap.data() as UserProfile;
  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const secret = secretSnap.exists ?
    (secretSnap.data() as GoogleOAuthSecret) :
    null;

  const granted = new Set<string>(secret ? secret.scopes : []);
  const grantedGmail = granted.has(
    "https://www.googleapis.com/auth/gmail.readonly"
  ) ? "read" : "off";
  const grantedCal = granted.has(
    "https://www.googleapis.com/auth/calendar.events"
  ) ? "act" : (granted.has(
      "https://www.googleapis.com/auth/calendar.readonly"
    ) ? "read" : "off");
  const grantedTasks = granted.has(
    "https://www.googleapis.com/auth/tasks"
  ) ? "act" : (granted.has(
      "https://www.googleapis.com/auth/tasks.readonly"
    ) ? "read" : "off");
  const grantedDrive = granted.has(DRIVE_FILE_SCOPE) ? "act" : "off";

  const gmailLevel = prefs.gmailLevel ?? (prefs.gmailEnabled ? "read" : "off");
  const calendarLevel =
    prefs.calendarLevel ?? (prefs.calendarEnabled ? "read" : "off");
  const tasksLevel = prefs.tasksLevel ?? (prefs.tasksEnabled ? "read" : "off");
  const driveLevel = prefs.driveLevel ?? (prefs.driveEnabled ? "read" : "off");

  res.status(200).json({
    displayName: profile.displayName,
    maskedPhone: maskPhone(profile.phoneE164),
    googleConnected: Boolean(secret),
    needsReconnect: Boolean(secret?.needsReconnect),
    grantedScopes: secret ? secret.scopes : [],
    grantedLevels: {
      gmail: grantedGmail,
      calendar: grantedCal,
      tasks: grantedTasks,
      drive: grantedDrive,
    },
    preferences: {
      gmailEnabled: gmailLevel === "read",
      calendarEnabled: calendarLevel !== "off",
      tasksEnabled: tasksLevel !== "off",
      driveEnabled: driveLevel !== "off",
      gmailLevel,
      calendarLevel,
      tasksLevel,
      driveLevel,
      driveWorkspaceFolderId: prefs.driveWorkspaceFolderId ?? null,
      expensesSheetId: prefs.expensesSheetId ?? null,
      expensesSheetName: prefs.expensesSheetName ?? null,
      expensesSheetTabName: prefs.expensesSheetTabName ?? null,
      expensesReceiptsFolderId: prefs.expensesReceiptsFolderId ?? null,
      expensesReceiptsFolderName: prefs.expensesReceiptsFolderName ?? null,
      receiptRoutineEnabled: prefs.receiptRoutineEnabled ?? false,
      receiptRoutineFrequency: prefs.receiptRoutineFrequency ?? "weekly",
      receiptRoutineDay: prefs.receiptRoutineDay ?? 0,
      receiptRoutineTime: prefs.receiptRoutineTime ?? "09:00",
      receiptSourceFolderId: prefs.receiptSourceFolderId ?? null,
      receiptSourceFolderName: prefs.receiptSourceFolderName ?? null,
      receiptLastSyncMs: prefs.receiptLastSyncMs ?? null,
      watchdogEnabled: prefs.watchdogEnabled ?? true,
      watchdogDriftPct: prefs.watchdogDriftPct ?? 3,
      watchdogDriftAbs: prefs.watchdogDriftAbs ?? 10,
      watchdogVatRate: prefs.watchdogVatRate ?? 0.18,
      voiceEnabled: prefs.voiceEnabled ?? true,
      memoryEnabled: prefs.memoryEnabled ?? true,
      blackBoxEnabled: prefs.blackBoxEnabled ?? true,
      chatRetentionDays: prefs.chatRetentionDays ?? 90,
      familySharedEnabled: prefs.familySharedEnabled ?? false,
      systemPromptCustom: prefs.systemPromptCustom ?? "",
    },
  });
}

/**
 * POST /assistant/api/preferences
 * Updates user preference toggles, enforcing that Google toggles cannot be
 * enabled without the corresponding granted OAuth scope.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleUpdatePreferences(
  req: Request,
  res: Response,
  deps: MagicLinkDeps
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

  const parsed = UpdatePreferencesRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const userRef = deps.db.collection("users").doc(session.userId);
  const secretSnap = await userRef
    .collection("secrets")
    .doc("google_oauth")
    .get();
  const grantedSet = new Set<string>(
    secretSnap.exists ?
      (secretSnap.data() as GoogleOAuthSecret).scopes :
      []
  );

  const hasGmailRead = grantedSet.has(
    "https://www.googleapis.com/auth/gmail.readonly"
  );
  const hasCalWrite = grantedSet.has(
    "https://www.googleapis.com/auth/calendar.events"
  );
  const hasCalRead =
    hasCalWrite ||
    grantedSet.has("https://www.googleapis.com/auth/calendar.readonly");
  const hasTasksWrite = grantedSet.has(
    "https://www.googleapis.com/auth/tasks"
  );
  const hasTasksRead =
    hasTasksWrite ||
    grantedSet.has("https://www.googleapis.com/auth/tasks.readonly");
  const hasDriveFile = grantedSet.has(DRIVE_FILE_SCOPE);

  const reqGmail =
    parsed.data.gmailLevel ?? (parsed.data.gmailEnabled ? "read" : "off");
  const reqCal =
    parsed.data.calendarLevel ??
    (parsed.data.calendarEnabled ? "read" : "off");
  const reqTasks =
    parsed.data.tasksLevel ?? (parsed.data.tasksEnabled ? "read" : "off");
  const reqDrive =
    parsed.data.driveLevel ?? (parsed.data.driveEnabled ? "read" : "off");

  // Persist the user's desired "Allowed by you" levels; tools & executors
  // still enforce that the matching Google OAuth scope is actually granted.
  const gmailLevel = reqGmail === "read" ? "read" : "off";
  const calendarLevel =
    reqCal === "act" ? "act" : reqCal === "read" ? "read" : "off";
  const tasksLevel =
    reqTasks === "act" ? "act" : reqTasks === "read" ? "read" : "off";
  const driveLevel =
    reqDrive === "act" ? "act" : reqDrive === "read" ? "read" : "off";

  let expensesSheetUpdate:
    | { expensesSheetId: string | null; expensesSheetName: string | null }
    | undefined;
  if (parsed.data.expensesSheetId !== undefined) {
    if (parsed.data.expensesSheetId === null) {
      expensesSheetUpdate = {expensesSheetId: null, expensesSheetName: null};
    } else {
      const sheetSnap = await userRef
        .collection("drive_files")
        .doc(parsed.data.expensesSheetId)
        .get();
      if (!sheetSnap.exists) {
        res.status(400).json({error: "Invalid expensesSheetId"});
        return;
      }
      const sheetDoc = sheetSnap.data() as UserDriveFileDoc;
      if (sheetDoc.fileType !== "sheet") {
        res.status(400).json({error: "Expenses target must be a Google Sheet"});
        return;
      }
      expensesSheetUpdate = {
        expensesSheetId: sheetDoc.fileId,
        expensesSheetName: sheetDoc.name,
      };
    }
  }

  const sanitizedPrefs: UserPreferences = {
    gmailEnabled: gmailLevel === "read" && hasGmailRead,
    calendarEnabled: calendarLevel !== "off" && hasCalRead,
    tasksEnabled: tasksLevel !== "off" && hasTasksRead,
    driveEnabled: driveLevel !== "off" && hasDriveFile,
    gmailLevel,
    calendarLevel,
    tasksLevel,
    driveLevel,
    ...(expensesSheetUpdate ?? {}),
    ...(parsed.data.expensesSheetTabName !== undefined ?
      {expensesSheetTabName: parsed.data.expensesSheetTabName} :
      {}),
    ...(parsed.data.receiptRoutineEnabled !== undefined ?
      {receiptRoutineEnabled: parsed.data.receiptRoutineEnabled} :
      {}),
    ...(parsed.data.receiptRoutineFrequency !== undefined ?
      {receiptRoutineFrequency: parsed.data.receiptRoutineFrequency} :
      {}),
    ...(parsed.data.receiptRoutineDay !== undefined ?
      {receiptRoutineDay: parsed.data.receiptRoutineDay} :
      {}),
    ...(parsed.data.receiptRoutineTime !== undefined ?
      {receiptRoutineTime: parsed.data.receiptRoutineTime} :
      {}),
    ...(parsed.data.receiptSourceFolderId !== undefined ?
      {receiptSourceFolderId: parsed.data.receiptSourceFolderId} :
      {}),
    ...(parsed.data.receiptSourceFolderName !== undefined ?
      {receiptSourceFolderName: parsed.data.receiptSourceFolderName} :
      {}),
    ...(parsed.data.watchdogEnabled !== undefined ?
      {watchdogEnabled: parsed.data.watchdogEnabled} :
      {}),
    ...(parsed.data.watchdogDriftPct !== undefined ?
      {watchdogDriftPct: parsed.data.watchdogDriftPct} :
      {}),
    ...(parsed.data.watchdogDriftAbs !== undefined ?
      {watchdogDriftAbs: parsed.data.watchdogDriftAbs} :
      {}),
    ...(parsed.data.watchdogVatRate !== undefined ?
      {watchdogVatRate: parsed.data.watchdogVatRate} :
      {}),
    ...(parsed.data.voiceEnabled !== undefined ?
      {voiceEnabled: parsed.data.voiceEnabled} :
      {}),
    ...(parsed.data.memoryEnabled !== undefined ?
      {memoryEnabled: parsed.data.memoryEnabled} :
      {}),
    ...(parsed.data.blackBoxEnabled !== undefined ?
      {blackBoxEnabled: parsed.data.blackBoxEnabled} :
      {}),
    ...(parsed.data.chatRetentionDays !== undefined ?
      {chatRetentionDays: parsed.data.chatRetentionDays} :
      {}),
    familySharedEnabled: parsed.data.familySharedEnabled,
    ...(parsed.data.systemPromptCustom !== undefined ?
      {systemPromptCustom: parsed.data.systemPromptCustom} :
      {}),
  };

  await userRef
    .collection("config")
    .doc("preferences")
    .set(sanitizedPrefs, {merge: true});

  logAction("prefs.updated", {
    userId: session.userId,
    preferences: {
      gmailEnabled: sanitizedPrefs.gmailEnabled,
      calendarEnabled: sanitizedPrefs.calendarEnabled,
      tasksEnabled: sanitizedPrefs.tasksEnabled,
      driveEnabled: sanitizedPrefs.driveEnabled,
      familySharedEnabled: sanitizedPrefs.familySharedEnabled,
    },
  });

  res.status(200).json({status: "updated", preferences: sanitizedPrefs});
}

export type AssistantAppDeps = OAuthDeps &
  ChatDeps &
  GoogleSignInDeps &
  ActionDeps &
  DriveApiDeps &
  TraceApiDeps &
  VoiceDeps &
  ResearchApiDeps &
  RoutineApiDeps &
  ReceiptBatchApiDeps &
  WatchdogApiDeps &
  GmailResearchApiDeps;

/**
 * Builds the Express application for /assistant/** routes.
 * @param {Function} getDeps Lazy dependency factory.
 * @return {express.Express} Configured Express app.
 */
export function createAssistantApp(
  getDeps: () => AssistantAppDeps
): express.Express {
  const app = express();
  app.use(express.json({limit: "15mb"}));

  const wrap = (
    fn: (
      req: Request,
      res: Response,
      deps: AssistantAppDeps
    ) => Promise<void>
  ) => {
    return async (req: ExpressRequest, res: Response) => {
      try {
        await fn(req as unknown as Request, res, getDeps());
      } catch (err) {
        logger.error("Unhandled assistantApi error", sanitizeError(err));
        if (!res.headersSent) {
          res.status(500).json({error: "Internal Server Error"});
        }
      }
    };
  };

  app.get("/assistant/api/auth/config", wrap(async (_req, res, deps) => {
    res.status(200).json({googleClientId: deps.clientId});
  }));
  app.post("/assistant/auth/verify", wrap(handleVerifyMagicLink));
  app.post("/assistant/auth/google", wrap(handleGoogleSignIn));
  app.post("/assistant/auth/logout", wrap(handleLogout));
  app.post("/assistant/auth/logout-all", wrap(handleLogoutAll));
  app.get("/assistant/api/preferences", wrap(handleGetPreferences));
  app.post("/assistant/api/preferences", wrap(handleUpdatePreferences));
  app.get("/assistant/api/chat", wrap(handleChatHistoryGet));
  app.post("/assistant/api/chat", wrap(handleChatPost));
  app.delete("/assistant/api/chat", wrap(handleChatClear));
  app.post("/assistant/api/chat/cancel", wrap(handleChatCancel));
  app.post(
    "/assistant/api/actions/:actionId/approve",
    (req, res) => wrap((r, s, d) =>
      handleApproveAction(r, s, d, req.params.actionId)
    )(req, res)
  );
  app.post(
    "/assistant/api/actions/:actionId/reject",
    (req, res) => wrap((r, s, d) =>
      handleRejectAction(r, s, d, req.params.actionId)
    )(req, res)
  );
  app.post(
    "/assistant/api/actions/:actionId/edit",
    (req, res) => wrap((r, s, d) =>
      handleEditAction(r, s, d, req.params.actionId)
    )(req, res)
  );
  app.post("/assistant/api/voice/transcribe", wrap(handleVoiceTranscribe));
  app.post(
    "/assistant/api/research/:jobId/start",
    (req, res) => wrap((r, s, d) =>
      handleStartResearchJob(r, s, d, req.params.jobId)
    )(req, res)
  );
  app.post(
    "/assistant/api/research/:jobId/reject",
    (req, res) => wrap((r, s, d) =>
      handleRejectResearchJob(r, s, d, req.params.jobId)
    )(req, res)
  );
  app.get("/assistant/api/documents", wrap(handleListDocuments));
  app.get(
    "/assistant/api/documents/:docId",
    (req, res) => wrap((r, s, d) =>
      handleGetDocument(r, s, d, req.params.docId)
    )(req, res)
  );
  app.patch(
    "/assistant/api/documents/:docId",
    (req, res) => wrap((r, s, d) =>
      handleUpdateDocument(r, s, d, req.params.docId)
    )(req, res)
  );
  app.delete(
    "/assistant/api/documents/:docId",
    (req, res) => wrap((r, s, d) =>
      handleDeleteDocument(r, s, d, req.params.docId)
    )(req, res)
  );
  app.get("/assistant/api/drive/files", wrap(handleListDriveFiles));
  app.get(
    "/assistant/api/traces/:turnId",
    (req, res) => wrap((r, s, d) =>
      handleGetTrace(r, s, d, req.params.turnId)
    )(req, res)
  );
  app.get(
    "/assistant/api/traces/:turnId/source/:sourceId",
    (req, res) => wrap((r, s, d) =>
      handleGetTraceSourcePreview(
        r,
        s,
        d,
        req.params.turnId,
        req.params.sourceId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/drive/picker-token",
    wrap(handleGetDrivePickerToken)
  );
  app.post("/assistant/api/drive/files/attach", wrap(handleAttachDriveFiles));
  app.post(
    "/assistant/api/drive/expenses-folder",
    wrap(handleSetExpensesFolder)
  );
  app.post(
    "/assistant/api/drive/expenses-sheet/create",
    wrap(handleCreateExpensesSheet)
  );
  app.delete(
    "/assistant/api/drive/files/:fileId",
    (req, res) => wrap((r, s, d) =>
      handleRemoveDriveFile(r, s, d, req.params.fileId)
    )(req, res)
  );
  app.get("/assistant/api/routines", wrap(handleListRoutines));
  // Generic Spaces Engine (Phase 1)
  app.get("/assistant/api/spaces", async (req, res) => {
    await wrap(async (r, s, d) => {
      const session = await resolveSession(r, d);
      if (session) {
        await ensureDefaultSubscriptionsSpace({
          db: d.db,
          userId: session.userId,
        });
      }
      await handleListSpaces(r, s, d);
    })(req, res);
  });
  app.get("/assistant/api/spaces/families", wrap(handleListUserFamilies));
  app.post(
    "/assistant/api/routines/:routineId/promote/preview",
    (req, res) => wrap((r, s, d) =>
      handlePromoteRoutinePreview(
        r,
        s,
        {
          ...d,
          projectId: process.env.GCLOUD_PROJECT || "familyai-assistant",
        },
        req.params.routineId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/routines/:routineId/promote/confirm",
    (req, res) => wrap((r, s, d) =>
      handlePromoteRoutineConfirm(
        r,
        s,
        {
          ...d,
          projectId: process.env.GCLOUD_PROJECT || "familyai-assistant",
        },
        req.params.routineId
      )
    )(req, res)
  );
  app.get("/assistant/api/spaces/subscriptions/status", (req, res) =>
    wrap((r, s, d) =>
      handleGetSubscriptionsStatus(r, s, {
        ...d,
        enqueueSubscriptionScan: async (
          payload: SubscriptionSyncTaskPayload
        ) => {
          const queue = getFunctions().taskQueue(
            "locations/europe-west1/functions/processSubscriptionSyncTask"
          );
          await queue.enqueue(payload);
        },
      })
    )(req, res)
  );
  app.post("/assistant/api/spaces/subscriptions/scan", (req, res) =>
    wrap((r, s, d) =>
      handleStartSubscriptionsScan(r, s, {
        ...d,
        enqueueSubscriptionScan: async (
          payload: SubscriptionSyncTaskPayload
        ) => {
          const queue = getFunctions().taskQueue(
            "locations/europe-west1/functions/processSubscriptionSyncTask"
          );
          await queue.enqueue(payload);
        },
      })
    )(req, res)
  );
  app.post("/assistant/api/spaces/subscriptions/routine/opt-in", (req, res) =>
    wrap((r, s, d) =>
      handleOptInSubscriptionsRoutine(r, s, {
        ...d,
        enqueueSubscriptionScan: async () => undefined,
      })
    )(req, res)
  );
  app.post("/assistant/api/spaces", wrap(handleCreateSpace));
  app.patch(
    "/assistant/api/spaces/:spaceId",
    (req, res) => wrap((r, s, d) =>
      handleUpdateSpace(r, s, d, req.params.spaceId)
    )(req, res)
  );
  app.post(
    "/assistant/api/spaces/:spaceId/pause",
    (req, res) => wrap((r, s, d) =>
      handleSetSpacePaused(r, s, d, req.params.spaceId)
    )(req, res)
  );
  app.delete(
    "/assistant/api/spaces/:spaceId",
    (req, res) => wrap((r, s, d) =>
      handleDeleteSpace(r, s, d, req.params.spaceId)
    )(req, res)
  );
  app.get(
    "/assistant/api/spaces/:spaceId/records",
    (req, res) => wrap((r, s, d) =>
      handleListSpaceRecords(r, s, d, req.params.spaceId)
    )(req, res)
  );
  app.post(
    "/assistant/api/spaces/:spaceId/records",
    (req, res) => wrap((r, s, d) =>
      handleAddSpaceRecord(r, s, d, req.params.spaceId)
    )(req, res)
  );
  app.patch(
    "/assistant/api/spaces/:spaceId/records/:recordId",
    (req, res) => wrap((r, s, d) =>
      handleUpdateSpaceRecord(
        r,
        s,
        d,
        req.params.spaceId,
        req.params.recordId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/spaces/:spaceId/records/:recordId/status",
    (req, res) => wrap((r, s, d) =>
      handleSetSpaceRecordStatus(
        r,
        s,
        d,
        req.params.spaceId,
        req.params.recordId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/spaces/:spaceId/records/:recordId/acknowledge",
    (req, res) => wrap((r, s, d) =>
      handleAcknowledgeSpaceRecord(
        r,
        s,
        d,
        req.params.spaceId,
        req.params.recordId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/spaces/:spaceId/records/:recordId/resolve-price",
    (req, res) => wrap((r, s, d) =>
      handleResolveSpacePriceChange(
        r,
        s,
        d,
        req.params.spaceId,
        req.params.recordId
      )
    )(req, res)
  );
  app.post("/assistant/api/receipts/batch", wrap(handleCreateReceiptBatch));
  app.get(
    "/assistant/api/receipts/batches/pending",
    wrap(handleListPendingBatches)
  );
  app.get(
    "/assistant/api/receipts/batches/pending-count",
    wrap(handleGetPendingBatchCount)
  );
  app.get(
    "/assistant/api/receipts/batches/:batchId",
    (req, res) => wrap((r, s, d) =>
      handleGetReceiptBatch(r, s, d, req.params.batchId)
    )(req, res)
  );
  app.get(
    "/assistant/api/receipts/batches/:batchId/items/:itemId/preview",
    (req, res) => wrap((r, s, d) =>
      handlePreviewReceiptBatchItem(
        r,
        s,
        d,
        req.params.batchId,
        req.params.itemId
      )
    )(req, res)
  );
  app.post(
    "/assistant/api/receipts/batches/:batchId/approve",
    (req, res) => wrap((r, s, d) =>
      handleApproveReceiptBatch(r, s, d, req.params.batchId)
    )(req, res)
  );
  app.post(
    "/assistant/api/receipts/batches/:batchId/cancel",
    (req, res) => wrap((r, s, d) =>
      handleCancelReceiptBatch(r, s, d, req.params.batchId)
    )(req, res)
  );
  app.post("/assistant/api/receipts/sync/run", wrap(handleRunReceiptSyncNow));
  app.get("/assistant/api/receipts/sync/runs", wrap(handleListReceiptSyncRuns));
  app.post(
    "/assistant/api/watchdog/dispute-draft",
    wrap(handleWatchdogDisputeDraft)
  );
  app.get(
    "/assistant/api/watchdog/credits",
    wrap(handleListWatchdogCredits)
  );
  app.post(
    "/assistant/api/watchdog/credits/:creditId/status",
    (req, res) => wrap((r, s, d) =>
      handleUpdateWatchdogCreditStatus(r, s, d, req.params.creditId)
    )(req, res)
  );
  app.get(
    "/assistant/api/gmail-research/open",
    wrap(handleListOpenGmailResearchJobs)
  );
  app.post(
    "/assistant/api/gmail-research/:jobId/start",
    (req, res) => wrap((r, s, d) =>
      handleStartGmailResearchJob(r, s, d, req.params.jobId)
    )(req, res)
  );
  app.post(
    "/assistant/api/gmail-research/:jobId/cancel",
    (req, res) => wrap((r, s, d) =>
      handleCancelGmailResearchJob(r, s, d, req.params.jobId)
    )(req, res)
  );
  app.patch(
    "/assistant/api/routines/:routineId",
    (req, res) => wrap((r, s, d) =>
      handleUpdateRoutine(r, s, d, req.params.routineId)
    )(req, res)
  );
  app.delete(
    "/assistant/api/routines/:routineId",
    (req, res) => wrap((r, s, d) =>
      handleDeleteRoutine(r, s, d, req.params.routineId)
    )(req, res)
  );
  app.post("/assistant/api/routines/:routineId/run", (req, res) =>
    wrap((r, s, d) =>
      handleRunRoutineNow(r, s, d, req.params.routineId)
    )(req, res)
  );
  app.get("/assistant/api/memories", wrap(handleListMemories));
  app.post("/assistant/api/memories", wrap(handleCreateMemories));
  app.delete("/assistant/api/memories", wrap(handleDeleteAllMemories));
  app.patch("/assistant/api/memories/:memoryId", (req, res) =>
    wrap((r, s, d) =>
      handleUpdateMemory(r, s, d, req.params.memoryId)
    )(req, res)
  );
  app.delete("/assistant/api/memories/:memoryId", (req, res) =>
    wrap((r, s, d) =>
      handleDeleteMemory(r, s, d, req.params.memoryId)
    )(req, res)
  );
  app.get("/assistant/api/push/vapid-key", wrap(async (req, res, deps) => {
    const session = await resolveSession(req, deps);
    if (!session) {
      res.status(401).json({error: "Unauthorized"});
      return;
    }
    res.status(200).json({publicKey: process.env.VAPID_PUBLIC_KEY || ""});
  }));
  app.post("/assistant/api/push/subscribe", wrap(handlePushSubscribe));
  app.get("/assistant/oauth/start", wrap(handleOAuthStart));
  app.get("/assistant/oauth/callback", wrap(handleOAuthCallback));
  app.post("/assistant/oauth/disconnect", wrap(handleOAuthDisconnect));

  return app;
}

const assistantApp = createAssistantApp(() => {
  const clientId = googleOAuthClientId.value();
  const clientSecret = googleOAuthClientSecret.value();
  const redirectUri =
    process.env.GOOGLE_OAUTH_REDIRECT_URI || DEFAULT_REDIRECT_URI;
  const db = getDefaultFirestore();
  const projectId = process.env.GCLOUD_PROJECT || "familyai-assistant";
  return {
    db,
    projectId,
    clientId,
    clientSecret,
    createOAuthClient: () =>
      buildGoogleOAuthClient(clientId, clientSecret, redirectUri),
    verifyGoogleIdToken: async (idToken: string) => {
      const client = buildGoogleOAuthClient(
        clientId,
        clientSecret,
        redirectUri
      );
      const ticket = await client.verifyIdToken({
        idToken,
        audience: clientId,
      });
      const p = ticket.getPayload();
      return p ?
        {email: p.email, emailVerified: p.email_verified, sub: p.sub} :
        null;
    },
    enqueueTurn: async (payload: TurnTaskPayload) => {
      const queue = getFunctions().taskQueue(
        "locations/europe-west1/functions/processAssistantTurnTask"
      );
      await queue.enqueue(payload);
    },
    enqueueResearchJob: async (payload: ResearchTaskPayload) => {
      const queue = getFunctions().taskQueue(
        "locations/europe-west1/functions/processResearchJobTask"
      );
      await queue.enqueue(payload);
    },
    enqueueRoutineRun: async (payload: RoutineTaskPayload) => {
      const queue = getFunctions().taskQueue(
        "locations/europe-west1/functions/processRoutineRunTask"
      );
      await queue.enqueue(payload);
    },
    enqueueReceiptBatch: async (payload: ReceiptBatchTaskPayload) => {
      const queue = getFunctions().taskQueue(
        "locations/europe-west1/functions/processReceiptBatchTask"
      );
      await queue.enqueue(payload);
    },
    enqueueGmailResearchJob: async (payload: GmailResearchTaskPayload) => {
      const queue = getFunctions().taskQueue(
        "locations/europe-west1/functions/processGmailResearchJobTask"
      );
      await queue.enqueue(payload);
    },
  };
});

/**
 * Cloud Function serving /assistant/** portal API and OAuth endpoints.
 */
export const assistantApi = onRequest(
  {
    region: "me-west1",
    maxInstances: 10,
    secrets: [googleOAuthClientId, googleOAuthClientSecret],
  },
  assistantApp
);

/**
 * Firestore trigger: revokes Google OAuth secrets and active web sessions
 * whenever a member is removed from families/{familyId}.
 */
export const onFamilyMemberRemoved = onDocumentUpdated(
  {
    document: "families/{familyId}",
    region: "me-west1",
    secrets: [googleOAuthClientId, googleOAuthClientSecret],
  },
  async (event) => {
    const before = event.data?.before.data() as Family | undefined;
    const after = event.data?.after.data() as Family | undefined;
    if (!before || !after) {
      return;
    }

    const afterSet = new Set(after.memberIds);
    const removed = before.memberIds.filter((id) => !afterSet.has(id));
    if (removed.length === 0) {
      return;
    }

    const clientId = googleOAuthClientId.value();
    const clientSecret = googleOAuthClientSecret.value();
    const redirectUri =
      process.env.GOOGLE_OAUTH_REDIRECT_URI || DEFAULT_REDIRECT_URI;
    const deps: OAuthDeps = {
      db: getDefaultFirestore(),
      clientId,
      createOAuthClient: () =>
        buildGoogleOAuthClient(clientId, clientSecret, redirectUri),
    };

    for (const userId of removed) {
      await disconnectUserGoogleAccount(deps, userId, true);
      await purgeAllUserMemories(deps.db, userId);
      logAction("family.member_removed", {userId});
    }
  }
);

/**
 * Cloud Tasks worker executing a single assistant turn in Vertex AI eu.
 */
export const processAssistantTurnTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 300,
    retryConfig: {maxAttempts: 1, minBackoffSeconds: 5},
    rateLimits: {maxConcurrentDispatches: 20},
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as TurnTaskPayload;
    const projectId = process.env.GCLOUD_PROJECT || "familyai-assistant";
    const privKey = vapidPrivateKey.value();
    await processAssistantTurn(
      {
        db: getDefaultFirestore(),
        projectId,
        clientId: googleOAuthClientId.value(),
        clientSecret: googleOAuthClientSecret.value(),
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);

/**
 * Cloud Tasks worker executing an isolated research/trip job in Vertex AI eu.
 */
export const processResearchJobTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 200,
    retryConfig: {maxAttempts: 2, minBackoffSeconds: 10},
    rateLimits: {maxConcurrentDispatches: 10},
    secrets: [vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as ResearchTaskPayload;
    const projectId = process.env.GCLOUD_PROJECT || "familyai-assistant";
    const privKey = vapidPrivateKey.value();
    await processResearchJob(
      {
        db: getDefaultFirestore(),
        projectId,
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);

/**
 * Cloud Tasks worker executing a Gmail subscription sync/scan job.
 */
export const processSubscriptionSyncTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 300,
    retryConfig: {maxAttempts: 1, minBackoffSeconds: 10},
    rateLimits: {maxConcurrentDispatches: 10},
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as SubscriptionSyncTaskPayload;
    const projectId = process.env.GCLOUD_PROJECT || "familyai-assistant";
    const privKey = vapidPrivateKey.value();
    await processSubscriptionSyncJob(
      {
        db: getDefaultFirestore(),
        projectId,
        clientId: googleOAuthClientId.value(),
        clientSecret: googleOAuthClientSecret.value(),
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);

/**
 * Daily zero-LLM date check across all stored `subscriptions` Spaces.
 */
export const dailySubscriptionsDateCheck = onSchedule(
  {
    schedule: "0 8 * * *",
    timeZone: "Asia/Jerusalem",
    region: "europe-west1",
    secrets: [vapidPrivateKey],
  },
  async () => {
    const privKey = vapidPrivateKey.value();
    await runDailySubscriptionsDateCheck({
      db: getDefaultFirestore(),
      sendWebPush: (sub, pushPayload) =>
        sendDefaultWebPush(sub, pushPayload, privKey),
    });
  }
);

/**
 * Cloud Scheduler tick every 5 minutes to enqueue due user routines
 * and due receipts folder-sync routines.
 */
export const routineSchedulerTick = onSchedule(
  {
    schedule: "every 5 minutes",
    region: "europe-west1",
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async () => {
    const db = getDefaultFirestore();
    await runRoutineSchedulerTick({
      db,
      enqueueRoutineRun: async (payload: RoutineTaskPayload) => {
        const queue = getFunctions().taskQueue(
          "locations/europe-west1/functions/processRoutineRunTask"
        );
        await queue.enqueue(payload);
      },
    });
    const privKey = vapidPrivateKey.value();
    await runReceiptRoutineSchedulerTick({
      db,
      projectId: process.env.GCLOUD_PROJECT || "familyai-assistant",
      clientId: googleOAuthClientId.value(),
      clientSecret: googleOAuthClientSecret.value(),
      sendWebPush: (sub, pushPayload) =>
        sendDefaultWebPush(sub, pushPayload, privKey),
      enqueueReceiptBatch: async (payload: ReceiptBatchTaskPayload) => {
        const queue = getFunctions().taskQueue(
          "locations/europe-west1/functions/processReceiptBatchTask"
        );
        await queue.enqueue(payload);
      },
    });
  }
);

/**
 * Cloud Tasks worker executing batch receipt extraction & dedup checks.
 */
export const processReceiptBatchTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 300,
    retryConfig: {maxAttempts: 2, minBackoffSeconds: 10},
    rateLimits: {maxConcurrentDispatches: 10},
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as ReceiptBatchTaskPayload;
    const privKey = vapidPrivateKey.value();
    await processReceiptBatch(
      {
        db: getDefaultFirestore(),
        projectId: process.env.GCLOUD_PROJECT || "familyai-assistant",
        clientId: googleOAuthClientId.value(),
        clientSecret: googleOAuthClientSecret.value(),
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);

/**
 * Cloud Tasks worker executing Deep Gmail Research (2-pass + bounded PDFs).
 */
export const processGmailResearchJobTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 300,
    retryConfig: {maxAttempts: 1, minBackoffSeconds: 10},
    rateLimits: {maxConcurrentDispatches: 5},
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as GmailResearchTaskPayload;
    const privKey = vapidPrivateKey.value();
    await processGmailResearchJob(
      {
        db: getDefaultFirestore(),
        projectId: process.env.GCLOUD_PROJECT || "familyai-assistant",
        clientId: googleOAuthClientId.value(),
        clientSecret: googleOAuthClientSecret.value(),
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);

/**
 * Cloud Tasks worker executing a scheduled or manual routine run.
 */
export const processRoutineRunTask = onTaskDispatched(
  {
    region: "europe-west1",
    memory: "512MiB",
    timeoutSeconds: 180,
    retryConfig: {maxAttempts: 2, minBackoffSeconds: 10},
    rateLimits: {maxConcurrentDispatches: 15},
    secrets: [googleOAuthClientId, googleOAuthClientSecret, vapidPrivateKey],
  },
  async (req) => {
    const payload = req.data as RoutineTaskPayload;
    const projectId = process.env.GCLOUD_PROJECT || "familyai-assistant";
    const privKey = vapidPrivateKey.value();
    await processRoutineRun(
      {
        db: getDefaultFirestore(),
        projectId,
        clientId: googleOAuthClientId.value(),
        clientSecret: googleOAuthClientSecret.value(),
        sendWebPush: (sub, pushPayload) =>
          sendDefaultWebPush(sub, pushPayload, privKey),
      },
      payload
    );
  }
);
