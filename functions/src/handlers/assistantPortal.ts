import express, {Request as ExpressRequest, Response} from "express";
import {getApps, initializeApp} from "firebase-admin/app";
import {Firestore, getFirestore} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {onDocumentUpdated} from "firebase-functions/v2/firestore";
import {onRequest, Request} from "firebase-functions/v2/https";
import {
  Family,
  GoogleOAuthSecret,
  UpdatePreferencesRequestSchema,
  UserPreferences,
  UserProfile,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  handleLogout,
  handleVerifyMagicLink,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";
import {
  buildGoogleOAuthClient,
  disconnectUserGoogleAccount,
  handleOAuthCallback,
  handleOAuthDisconnect,
  handleOAuthStart,
  OAuthDeps,
} from "./oauth.js";

export const googleOAuthClientId = defineSecret("GOOGLE_OAUTH_CLIENT_ID");
export const googleOAuthClientSecret = defineSecret(
  "GOOGLE_OAUTH_CLIENT_SECRET"
);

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

  res.status(200).json({
    displayName: profile.displayName,
    maskedPhone: maskPhone(profile.phoneE164),
    googleConnected: Boolean(secret),
    grantedScopes: secret ? secret.scopes : [],
    preferences: {
      gmailEnabled: prefs.gmailEnabled ?? false,
      calendarEnabled: prefs.calendarEnabled ?? false,
      tasksEnabled: prefs.tasksEnabled ?? false,
      familySharedEnabled: prefs.familySharedEnabled ?? true,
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

  const sanitizedPrefs: UserPreferences = {
    gmailEnabled:
      parsed.data.gmailEnabled &&
      grantedSet.has("https://www.googleapis.com/auth/gmail.readonly"),
    calendarEnabled:
      parsed.data.calendarEnabled &&
      grantedSet.has("https://www.googleapis.com/auth/calendar.readonly"),
    tasksEnabled:
      parsed.data.tasksEnabled &&
      grantedSet.has("https://www.googleapis.com/auth/tasks.readonly"),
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
      familySharedEnabled: sanitizedPrefs.familySharedEnabled,
    },
  });

  res.status(200).json({status: "updated", preferences: sanitizedPrefs});
}

/**
 * Builds the Express application for /assistant/** routes.
 * @param {Function} getDeps Lazy dependency factory.
 * @return {express.Express} Configured Express app.
 */
export function createAssistantApp(
  getDeps: () => OAuthDeps
): express.Express {
  const app = express();
  app.use(express.json({limit: "32kb"}));

  const wrap = (
    fn: (req: Request, res: Response, deps: OAuthDeps) => Promise<void>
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

  app.post("/assistant/auth/verify", wrap(handleVerifyMagicLink));
  app.post("/assistant/auth/logout", wrap(handleLogout));
  app.get("/assistant/api/preferences", wrap(handleGetPreferences));
  app.post("/assistant/api/preferences", wrap(handleUpdatePreferences));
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
  return {
    db: getDefaultFirestore(),
    clientId,
    createOAuthClient: () =>
      buildGoogleOAuthClient(clientId, clientSecret, redirectUri),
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
      logAction("family.member_removed", {userId});
    }
  }
);
