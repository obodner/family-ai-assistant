import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  CodeChallengeMethod,
  GenerateAuthUrlOpts,
  OAuth2Client,
} from "google-auth-library";
import {
  ALLOWED_OAUTH_SCOPES,
  AllowedOAuthScope,
  GoogleOAuthSecret,
  OAUTH_IDENTITY_SCOPES,
  OAUTH_REQUEST_SCOPES,
  OAuthStateDoc,
  UserPreferences,
  UserProfile,
} from "../types/schema.js";
import {decryptToken, encryptToken, KmsClientLike} from "../utils/kms.js";
import {logAction} from "../utils/auditLog.js";
import {sanitizeError} from "../utils/sanitize.js";
import {purgeUserTraces} from "./traces.js";
import {
  DRIVE_FILE_SCOPE,
  ensureWorkspaceFolder,
} from "./drive.js";
import {ensureDefaultDailyTasksRoutine} from "./routines.js";
import {
  getAllowedOrigins,
  isRecentAuth,
  MagicLinkDeps,
  resolveSession,
  sha256Hex,
  verifyAllowedOrigin,
} from "./magicLink.js";

const OAUTH_STATE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_PORTAL_ORIGIN = "https://assistant.mytiktak.com";

export interface OAuthClientLike {
  generateAuthUrl(opts: GenerateAuthUrlOpts): string;
  getToken(opts: {
    code: string;
    codeVerifier?: string;
  }): Promise<{
    tokens: {
      access_token?: string | null;
      refresh_token?: string | null;
      id_token?: string | null;
      scope?: string | null;
    };
  }>;
  verifyIdToken(opts: {
    idToken: string;
    audience: string;
  }): Promise<{
    getPayload():
      | {sub?: string; email?: string; email_verified?: boolean}
      | undefined;
  }>;
  revokeToken(token: string): Promise<unknown>;
}

export interface OAuthDeps extends MagicLinkDeps {
  db: Firestore;
  clientId: string;
  createOAuthClient: () => OAuthClientLike;
  kmsClient?: KmsClientLike;
  fetchFn?: typeof fetch;
}

/**
 * Creates a standard google-auth-library OAuth2Client.
 * @param {string} clientId Google OAuth Client ID.
 * @param {string} clientSecret Google OAuth Client Secret.
 * @param {string} redirectUri Registered callback URI.
 * @return {OAuth2Client} Configured OAuth2 client.
 */
export function buildGoogleOAuthClient(
  clientId: string,
  clientSecret: string,
  redirectUri: string
): OAuth2Client {
  return new OAuth2Client(clientId, clientSecret, redirectUri);
}

/**
 * Generates PKCE verifier and S256 challenge.
 * @return {object} PKCE verifier and challenge pair.
 */
function createPkcePair(): {codeVerifier: string; codeChallenge: string} {
  const codeVerifier = crypto.randomBytes(32).toString("base64url");
  const codeChallenge = crypto
    .createHash("sha256")
    .update(codeVerifier)
    .digest("base64url");
  return {codeVerifier, codeChallenge};
}

/**
 * Validates granted scopes strictly against ALLOWED_OAUTH_SCOPES.
 * @param {string} scopeString Space-delimited scopes from Google response.
 * @return {{valid: boolean, granted: AllowedOAuthScope[]}} Validation result.
 */
export function validateGrantedScopes(scopeString: string): {
  valid: boolean;
  granted: AllowedOAuthScope[];
} {
  const parts = scopeString
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length === 0) {
    return {valid: false, granted: []};
  }

  const allowlist = new Set<string>(ALLOWED_OAUTH_SCOPES);
  for (const scope of parts) {
    if (!allowlist.has(scope)) {
      return {valid: false, granted: []};
    }
  }

  return {valid: true, granted: parts as AllowedOAuthScope[]};
}

/**
 * GET /assistant/oauth/start
 * Initiates Google OAuth 2.0 flow with PKCE and session-bound single-use state.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {OAuthDeps} deps OAuth dependencies.
 * @return {Promise<void>}
 */
export async function handleOAuthStart(
  req: Request,
  res: Response,
  deps: OAuthDeps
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

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const rawState = crypto.randomBytes(32).toString("base64url");
  const stateHash = sha256Hex(rawState);
  const {codeVerifier, codeChallenge} = createPkcePair();

  const stateDoc: OAuthStateDoc = {
    userId: session.userId,
    sessionIdHash: session.sessionIdHash,
    codeVerifier,
    used: false,
    expiresAt: Timestamp.fromMillis(nowMs + OAUTH_STATE_TTL_MS),
    createdAt: Timestamp.fromMillis(nowMs),
  };

  await deps.db.collection("oauth_states").doc(stateHash).set(stateDoc);
  logAction("oauth.started", {userId: session.userId});

  const upgrade =
    typeof req.query.upgrade === "string" ? req.query.upgrade : "";
  const reduceMode = req.query.mode === "reduce";

  if (reduceMode) {
    await disconnectUserGoogleAccount(deps, session.userId, false);
    logAction("oauth.scope_reduced", {userId: session.userId});
  }

  let requestedScopes: string[] = [...OAUTH_REQUEST_SCOPES];
  let includeGranted = false;

  const UPGRADE_SCOPES: Record<string, string> = {
    calendar_act: "https://www.googleapis.com/auth/calendar.events",
    tasks_act: "https://www.googleapis.com/auth/tasks",
    drive_file: DRIVE_FILE_SCOPE,
  };

  if (Object.prototype.hasOwnProperty.call(UPGRADE_SCOPES, upgrade)) {
    requestedScopes = [...OAUTH_IDENTITY_SCOPES, UPGRADE_SCOPES[upgrade]];
    includeGranted = true;
  } else if (reduceMode) {
    const prefSnap = await deps.db
      .collection("users")
      .doc(session.userId)
      .collection("config")
      .doc("preferences")
      .get();
    const prefs =
      (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
    requestedScopes = [...OAUTH_IDENTITY_SCOPES];
    if (prefs.gmailEnabled || prefs.gmailLevel === "read") {
      requestedScopes.push("https://www.googleapis.com/auth/gmail.readonly");
    }
    if (prefs.calendarEnabled || prefs.calendarLevel === "read") {
      requestedScopes.push("https://www.googleapis.com/auth/calendar.readonly");
    }
    if (prefs.tasksEnabled || prefs.tasksLevel === "read") {
      requestedScopes.push("https://www.googleapis.com/auth/tasks.readonly");
    }
    if (
      prefs.driveEnabled ||
      prefs.driveLevel === "read" ||
      prefs.driveLevel === "act"
    ) {
      requestedScopes.push(DRIVE_FILE_SCOPE);
    }
  }

  const client = deps.createOAuthClient();
  const authUrl = client.generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    include_granted_scopes: includeGranted,
    scope: requestedScopes,
    state: rawState,
    code_challenge: codeChallenge,
    code_challenge_method: CodeChallengeMethod.S256,
  });

  res.redirect(302, authUrl);
}

/**
 * GET /assistant/oauth/callback
 * Validates session-bound state, exchanges PKCE code, enforces read-only
 * scope allowlist, validates id_token, and encrypts refresh_token via KMS.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {OAuthDeps} deps OAuth dependencies.
 * @return {Promise<void>}
 */
export async function handleOAuthCallback(
  req: Request,
  res: Response,
  deps: OAuthDeps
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

  const code = typeof req.query.code === "string" ? req.query.code : "";
  const rawState = typeof req.query.state === "string" ? req.query.state : "";
  if (!code || !rawState) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const stateHash = sha256Hex(rawState);
  const stateRef = deps.db.collection("oauth_states").doc(stateHash);

  let codeVerifier: string | null = null;
  await deps.db.runTransaction(async (tx) => {
    const snap = await tx.get(stateRef);
    if (!snap.exists) {
      return;
    }
    const data = snap.data() as OAuthStateDoc;
    if (
      data.used ||
      data.expiresAt.toMillis() <= nowMs ||
      data.sessionIdHash !== session.sessionIdHash ||
      data.userId !== session.userId
    ) {
      return;
    }
    tx.update(stateRef, {used: true});
    codeVerifier = data.codeVerifier;
  });

  if (!codeVerifier) {
    res.status(401).json({error: "Invalid or expired OAuth state"});
    return;
  }

  const client = deps.createOAuthClient();
  let tokens: {
    access_token?: string | null;
    refresh_token?: string | null;
    id_token?: string | null;
    scope?: string | null;
  };
  try {
    const tokenRes = await client.getToken({code, codeVerifier});
    tokens = tokenRes.tokens;
  } catch (err) {
    logger.error("OAuth code exchange failed", sanitizeError(err));
    res.status(502).json({error: "OAuth exchange failed"});
    return;
  }

  const tokenToRevoke = tokens.refresh_token || tokens.access_token || "";
  const scopeCheck = validateGrantedScopes(tokens.scope || "");

  // Verify granted write scopes are allowed by the user's capability config
  const prefSnap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("config")
    .doc("preferences")
    .get();
  const curPrefs =
    (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const grantedSetCheck = new Set<string>(scopeCheck.granted);
  const writeScopeMismatch =
    (grantedSetCheck.has("https://www.googleapis.com/auth/calendar.events") &&
      curPrefs.calendarLevel !== "act") ||
    (grantedSetCheck.has("https://www.googleapis.com/auth/tasks") &&
      curPrefs.tasksLevel !== "act");

  if (!scopeCheck.valid || writeScopeMismatch) {
    if (tokenToRevoke) {
      try {
        await client.revokeToken(tokenToRevoke);
      } catch (err) {
        logger.warn(
          "Failed revoking forbidden-scope token",
          sanitizeError(err)
        );
      }
    }
    logAction("oauth.rejected", {
      userId: session.userId,
      statusCode: 403,
      reason: "forbidden_scope",
    }, "warn");
    res.status(403).json({error: "Forbidden OAuth scope granted"});
    return;
  }

  if (!tokens.id_token) {
    res.status(400).json({error: "Missing id_token"});
    return;
  }

  let googleSub = "";
  let googleEmail = "";
  try {
    const ticket = await client.verifyIdToken({
      idToken: tokens.id_token,
      audience: deps.clientId,
    });
    const payload = ticket.getPayload();
    if (!payload?.sub) {
      res.status(401).json({error: "Invalid id_token"});
      return;
    }
    googleSub = payload.sub;
    googleEmail = payload.email || "";
  } catch (err) {
    logger.error("id_token verification failed", sanitizeError(err));
    res.status(401).json({error: "Invalid id_token"});
    return;
  }

  const userSnap = await deps.db.collection("users").doc(session.userId).get();
  const userProfile = userSnap.data() as UserProfile | undefined;
  if (
    userProfile?.expectedEmail &&
    googleEmail.toLowerCase() !== userProfile.expectedEmail.toLowerCase()
  ) {
    if (tokenToRevoke) {
      try {
        await client.revokeToken(tokenToRevoke);
      } catch (err) {
        logger.warn(
          "Failed revoking mismatched-email token",
          sanitizeError(err)
        );
      }
    }
    res.status(403).json({error: "Google account email mismatch"});
    return;
  }

  if (!tokens.refresh_token) {
    res.status(400).json({error: "Missing refresh_token; please re-consent"});
    return;
  }

  const encryptedRefreshToken = await encryptToken(
    tokens.refresh_token,
    session.userId,
    deps.kmsClient
  );

  const secretDoc: GoogleOAuthSecret = {
    encryptedRefreshToken,
    scopes: scopeCheck.granted,
    googleSub,
    updatedAt: Timestamp.fromMillis(nowMs),
  };

  await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("secrets")
    .doc("google_oauth")
    .set(secretDoc);

  // Disable toggles for any optional read-only/write scopes not granted
  const grantedSet = new Set<string>(scopeCheck.granted);
  const hasGmail = grantedSet.has("https://www.googleapis.com/auth/gmail.readonly");
  const hasCalWrite = grantedSet.has(
    "https://www.googleapis.com/auth/calendar.events"
  );
  const hasCalRead =
    hasCalWrite ||
    grantedSet.has("https://www.googleapis.com/auth/calendar.readonly");
  const hasTasksWrite = grantedSet.has("https://www.googleapis.com/auth/tasks");
  const hasTasksRead =
    hasTasksWrite ||
    grantedSet.has("https://www.googleapis.com/auth/tasks.readonly");
  const hasDriveFile = grantedSet.has(DRIVE_FILE_SCOPE);

  const prefUpdates: Record<string, unknown> = {};
  if (!hasGmail) {
    prefUpdates.gmailEnabled = false;
    prefUpdates.gmailLevel = "off";
  }
  if (!hasCalRead) {
    prefUpdates.calendarEnabled = false;
    prefUpdates.calendarLevel = "off";
  }
  if (!hasTasksRead) {
    prefUpdates.tasksEnabled = false;
    prefUpdates.tasksLevel = "off";
  }
  if (!hasDriveFile) {
    prefUpdates.driveEnabled = false;
    prefUpdates.driveLevel = "off";
  }
  if (Object.keys(prefUpdates).length > 0) {
    await deps.db
      .collection("users")
      .doc(session.userId)
      .collection("config")
      .doc("preferences")
      .set(prefUpdates, {merge: true});
  }

  // Auto-provision dedicated "TikTak AI Assistant" Drive folder on connect
  if (hasDriveFile && tokens.access_token) {
    try {
      await ensureWorkspaceFolder(
        deps.db,
        session.userId,
        tokens.access_token,
        deps.fetchFn ?? fetch,
        curPrefs.driveWorkspaceFolderId
      );
    } catch (err) {
      logger.warn(
        "Best-effort Drive workspace folder provisioning failed",
        {userId: session.userId, ...sanitizeError(err)}
      );
    }
  }

  // Seed default daily tasks routine on Google connect (best-effort)
  await ensureDefaultDailyTasksRoutine(deps.db, session.userId, nowMs).catch(
    (err) =>
      logger.warn(
        "Best-effort default routine seeding failed",
        {userId: session.userId, ...sanitizeError(err)}
      )
  );

  if (deps.sendWhatsAppMessage) {
    await deps.sendWhatsAppMessage(
      session.userId,
      "חשבון Google חובר בהצלחה לעוזר האישי."
    );
  }

  logAction("oauth.connected", {
    userId: session.userId,
    grantedScopes: scopeCheck.granted,
  });

  const portalOrigin =
    deps.portalOrigin || process.env.PORTAL_ORIGIN || DEFAULT_PORTAL_ORIGIN;
  res.redirect(302, `${portalOrigin}/?connected=1`);
}

/**
 * Revokes Google OAuth token, deletes secrets/google_oauth, disables Google
 * toggles, and optionally invalidates all web_sessions for the user.
 *
 * @param {OAuthDeps} deps OAuth & KMS dependencies.
 * @param {string} userId Target userId.
 * @param {boolean} revokeAllSessions Whether to delete all web_sessions.
 * @return {Promise<void>}
 */
export async function disconnectUserGoogleAccount(
  deps: OAuthDeps,
  userId: string,
  revokeAllSessions: boolean
): Promise<void> {
  const secretRef = deps.db
    .collection("users")
    .doc(userId)
    .collection("secrets")
    .doc("google_oauth");

  const secretSnap = await secretRef.get();
  if (secretSnap.exists) {
    const data = secretSnap.data() as GoogleOAuthSecret;
    try {
      const plaintext = await decryptToken(
        data.encryptedRefreshToken,
        userId,
        deps.kmsClient
      );
      const client = deps.createOAuthClient();
      await client.revokeToken(plaintext);
    } catch (err) {
      logger.warn("Best-effort Google token revocation failed", {
        userId,
        ...sanitizeError(err),
      });
    }
    await secretRef.delete();
  }

  await deps.db
    .collection("users")
    .doc(userId)
    .collection("config")
    .doc("preferences")
    .set(
      {
        gmailEnabled: false,
        calendarEnabled: false,
        tasksEnabled: false,
        driveEnabled: false,
        driveLevel: "off",
      },
      {merge: true}
    );

  if (revokeAllSessions) {
    const [sessionsSnap, subsSnap] = await Promise.all([
      deps.db.collection("web_sessions").where("userId", "==", userId).get(),
      deps.db
        .collection("users")
        .doc(userId)
        .collection("push_subscriptions")
        .get(),
    ]);
    const batch = deps.db.batch();
    for (const docSnap of sessionsSnap.docs) {
      batch.delete(docSnap.ref);
    }
    for (const docSnap of subsSnap.docs) {
      batch.delete(docSnap.ref);
    }
    await batch.commit();

    // Purge session history and Black Box traces only on full removal
    await purgeUserTraces(deps.db, userId);
    await deps.db
      .collection("users")
      .doc(userId)
      .collection("sessions")
      .doc("active")
      .delete();
  }

  logAction("oauth.disconnected", {userId});
}

/**
 * POST /assistant/oauth/disconnect
 * Disconnects Google OAuth for the authenticated user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {OAuthDeps} deps OAuth dependencies.
 * @return {Promise<void>}
 */
export async function handleOAuthDisconnect(
  req: Request,
  res: Response,
  deps: OAuthDeps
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
  if (!isRecentAuth(session, nowMs)) {
    logAction("auth.step_up_required", {
      userId: session.userId,
      statusCode: 403,
    }, "warn");
    res.status(403).json({error: "Recent authentication required"});
    return;
  }

  await disconnectUserGoogleAccount(deps, session.userId, false);
  res.status(200).json({status: "disconnected"});
}
