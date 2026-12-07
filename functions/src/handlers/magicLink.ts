import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  GoogleSignInRequestSchema,
  MagicLinkDoc,
  VerifyMagicLinkRequestSchema,
  WebSessionDoc,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {sanitizeError} from "../utils/sanitize.js";

const MAGIC_LINK_TTL_MS = 10 * 60 * 1000;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SESSION_ROLLING_WINDOW_MS = 15 * 24 * 60 * 60 * 1000;
const STEP_UP_AUTH_WINDOW_MS = 10 * 60 * 1000;
const RATE_LIMIT_MAX_LINKS = 3;
const DEFAULT_PORTAL_ORIGIN = "https://assistant.mytiktak.com";

export interface SessionContext {
  userId: string;
  sessionIdHash: string;
  lastAuthAtMs: number;
}

export interface MagicLinkDeps {
  db: Firestore;
  portalOrigin?: string;
  allowedOrigins?: string[];
  nowMs?: () => number;
  sendWhatsAppMessage?: (userId: string, text: string) => Promise<void>;
}

/**
 * Computes lowercase hex SHA-256 digest of a string.
 * @param {string} value Input string.
 * @return {string} Hex digest.
 */
export function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

/**
 * Parses a Cookie header into a key/value map.
 * @param {string | undefined} cookieHeader Raw Cookie header.
 * @return {Record<string, string>} Parsed cookies.
 */
export function parseCookies(
  cookieHeader: string | undefined
): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) {
    return result;
  }
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx <= 0) {
      continue;
    }
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    result[key] = decodeURIComponent(val);
  }
  return result;
}

/**
 * Returns configured allowed Origin values for CSRF protection on POSTs.
 * @param {MagicLinkDeps} deps Optional deps override.
 * @return {string[]} Allowed origins.
 */
export function getAllowedOrigins(deps?: {
  portalOrigin?: string;
  allowedOrigins?: string[];
}): string[] {
  if (deps?.allowedOrigins && deps.allowedOrigins.length > 0) {
    return deps.allowedOrigins;
  }
  const envOrigins = process.env.ALLOWED_PORTAL_ORIGINS;
  if (envOrigins) {
    return envOrigins.split(",").map((s) => s.trim()).filter(Boolean);
  }
  const primary =
    deps?.portalOrigin || process.env.PORTAL_ORIGIN || DEFAULT_PORTAL_ORIGIN;
  return [primary];
}

/**
 * Validates the Origin header on state-changing POST requests.
 * @param {Request} req Incoming HTTP request.
 * @param {string[]} allowedOrigins Allowed origin list.
 * @return {boolean} True if Origin matches an allowed origin.
 */
export function verifyAllowedOrigin(
  req: Request,
  allowedOrigins: string[]
): boolean {
  const origin = req.get("Origin");
  if (!origin) {
    return false;
  }
  return allowedOrigins.includes(origin);
}

/**
 * Issues a single-use, 10-minute WhatsApp magic link for a registered user,
 * enforcing rate limits (3 / 10m) and invalidating prior unused links.
 *
 * @param {MagicLinkDeps} deps Firestore and WhatsApp sender deps.
 * @param {string} userId Target userId.
 * @return {Promise<void>}
 */
export async function issueMagicLink(
  deps: MagicLinkDeps,
  userId: string
): Promise<void> {
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const windowStart = Timestamp.fromMillis(nowMs - MAGIC_LINK_TTL_MS);

  const recentSnap = await deps.db
    .collection("magic_links")
    .where("userId", "==", userId)
    .where("createdAt", ">=", windowStart)
    .get();

  if (recentSnap.size >= RATE_LIMIT_MAX_LINKS) {
    logAction("auth.magic_link.rate_limited", {userId}, "warn");
    throw new Error("RATE_LIMIT_EXCEEDED");
  }

  // Invalidate any prior unused links for this user
  const unusedSnap = await deps.db
    .collection("magic_links")
    .where("userId", "==", userId)
    .where("used", "==", false)
    .get();

  const batch = deps.db.batch();
  for (const docSnap of unusedSnap.docs) {
    batch.update(docSnap.ref, {used: true});
  }

  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(rawToken);
  const linkDoc: MagicLinkDoc = {
    userId,
    expiresAt: Timestamp.fromMillis(nowMs + MAGIC_LINK_TTL_MS),
    used: false,
    createdAt: Timestamp.fromMillis(nowMs),
  };

  batch.set(deps.db.collection("magic_links").doc(tokenHash), linkDoc);
  await batch.commit();

  const origin =
    deps.portalOrigin || process.env.PORTAL_ORIGIN || DEFAULT_PORTAL_ORIGIN;
  const magicUrl = `${origin}/#token=${rawToken}`;

  if (deps.sendWhatsAppMessage) {
    await deps.sendWhatsAppMessage(
      userId,
      `קישור חד-פעמי להגדרות העוזר (בתוקף ל-10 דקות):\n${magicUrl}`
    );
  }

  logAction("auth.magic_link.issued", {userId});
}

/**
 * Resolves the authenticated userId from the __session cookie.
 * @param {Request} req Incoming HTTP request.
 * @param {MagicLinkDeps} deps Firestore deps.
 * @return {Promise<SessionContext | null>} Verified session or null.
 */
export async function resolveSession(
  req: Request,
  deps: MagicLinkDeps
): Promise<SessionContext | null> {
  const cookies = parseCookies(req.get("Cookie"));
  const rawSessionId = cookies["__session"];
  if (!rawSessionId || rawSessionId.length < 32) {
    return null;
  }

  const sessionIdHash = sha256Hex(rawSessionId);
  const sessionSnap = await deps.db
    .collection("web_sessions")
    .doc(sessionIdHash)
    .get();

  if (!sessionSnap.exists) {
    return null;
  }

  const data = sessionSnap.data() as WebSessionDoc;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  if (!data.expiresAt || data.expiresAt.toMillis() <= nowMs) {
    return null;
  }

  // Rolling 30-day session extension when less than 15 days remain
  if (data.expiresAt.toMillis() - nowMs < SESSION_ROLLING_WINDOW_MS) {
    await deps.db
      .collection("web_sessions")
      .doc(sessionIdHash)
      .update({expiresAt: Timestamp.fromMillis(nowMs + SESSION_TTL_MS)});
  }

  const lastAuthAtMs = data.lastAuthAt ?
    data.lastAuthAt.toMillis() :
    (data.createdAt ? data.createdAt.toMillis() : 0);

  return {userId: data.userId, sessionIdHash, lastAuthAtMs};
}

/**
 * Checks whether the session has a recent authentication within 10 minutes
 * (step-up re-auth requirement for sensitive operations).
 * @param {SessionContext} session Resolved session context.
 * @param {number} nowMs Current epoch milliseconds.
 * @return {boolean} True if authenticated within the step-up window.
 */
export function isRecentAuth(session: SessionContext, nowMs: number): boolean {
  return nowMs - session.lastAuthAtMs <= STEP_UP_AUTH_WINDOW_MS;
}

/**
 * POST /assistant/auth/verify
 * Redeems a single-use magic link token and sets the __session cookie.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleVerifyMagicLink(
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

  const parsed = VerifyMagicLinkRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const tokenHash = sha256Hex(parsed.data.token);
  const linkRef = deps.db.collection("magic_links").doc(tokenHash);

  let resolvedUserId: string | null = null;
  try {
    await deps.db.runTransaction(async (tx) => {
      const snap = await tx.get(linkRef);
      if (!snap.exists) {
        return;
      }
      const data = snap.data() as MagicLinkDoc;
      if (data.used || data.expiresAt.toMillis() <= nowMs) {
        return;
      }
      tx.update(linkRef, {used: true});
      resolvedUserId = data.userId;
    });
  } catch (err) {
    logger.error("Magic link verification failed", sanitizeError(err));
    res.status(500).json({error: "Internal Server Error"});
    return;
  }

  if (!resolvedUserId) {
    logAction("auth.magic_link.rejected", {
      statusCode: 401,
      reason: "invalid_or_expired_token",
    }, "warn");
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const rawSessionId = crypto.randomBytes(32).toString("base64url");
  const sessionIdHash = sha256Hex(rawSessionId);
  const sessionDoc: WebSessionDoc = {
    userId: resolvedUserId,
    expiresAt: Timestamp.fromMillis(nowMs + SESSION_TTL_MS),
    lastAuthAt: Timestamp.fromMillis(nowMs),
    createdAt: Timestamp.fromMillis(nowMs),
  };

  await deps.db.collection("web_sessions").doc(sessionIdHash).set(sessionDoc);

  res.setHeader(
    "Set-Cookie",
    `__session=${rawSessionId}; HttpOnly; Secure; SameSite=Lax; ` +
      "Path=/; Max-Age=2592000"
  );
  logAction("auth.magic_link.verified", {userId: resolvedUserId});
  res.status(200).json({status: "authenticated"});
}

/**
 * POST /assistant/auth/logout
 * Deletes the active web_sessions document and clears __session.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleLogout(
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
  if (session) {
    await deps.db
      .collection("web_sessions")
      .doc(session.sessionIdHash)
      .delete();
    const subsSnap = await deps.db
      .collection("users")
      .doc(session.userId)
      .collection("push_subscriptions")
      .where("sessionIdHash", "==", session.sessionIdHash)
      .get();
    if (!subsSnap.empty) {
      const batch = deps.db.batch();
      for (const docSnap of subsSnap.docs) {
        batch.delete(docSnap.ref);
      }
      await batch.commit();
    }
    logAction("auth.logout", {userId: session.userId});
  }

  res.setHeader(
    "Set-Cookie",
    "__session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
  );
  res.status(200).json({status: "logged_out"});
}

/**
 * POST /assistant/auth/logout-all
 * Revokes all web_sessions and push_subscriptions for the authenticated user.
 * Requires recent authentication (step-up within 10 minutes).
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleLogoutAll(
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

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  if (!isRecentAuth(session, nowMs)) {
    logAction("auth.step_up_required", {
      userId: session.userId,
      statusCode: 403,
    }, "warn");
    res.status(403).json({error: "Recent authentication required"});
    return;
  }

  const [sessionsSnap, subsSnap] = await Promise.all([
    deps.db
      .collection("web_sessions")
      .where("userId", "==", session.userId)
      .get(),
    deps.db
      .collection("users")
      .doc(session.userId)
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

  logAction("auth.logout_all", {userId: session.userId});
  res.setHeader(
    "Set-Cookie",
    "__session=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0"
  );
  res.status(200).json({status: "logged_out_all"});
}

export interface GoogleSignInDeps extends MagicLinkDeps {
  verifyGoogleIdToken: (
    idToken: string
  ) => Promise<{email?: string; emailVerified?: boolean; sub?: string} | null>;
}

/**
 * POST /assistant/auth/google
 * In-PWA Google Sign-In for pre-approved family emails (expectedEmail).
 * Mints a 30-day rolling __session cookie with fresh lastAuthAt.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {GoogleSignInDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleGoogleSignIn(
  req: Request,
  res: Response,
  deps: GoogleSignInDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }

  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden"});
    return;
  }

  const parsed = GoogleSignInRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  let payload: {
    email?: string;
    emailVerified?: boolean;
    sub?: string;
  } | null = null;
  try {
    payload = await deps.verifyGoogleIdToken(parsed.data.idToken);
  } catch (err) {
    logger.warn("Google Sign-In idToken check failed", sanitizeError(err));
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  if (!payload?.email || !payload.emailVerified) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const normalizedEmail = payload.email.toLowerCase();
  const usersSnap = await deps.db
    .collection("users")
    .where("expectedEmail", "==", normalizedEmail)
    .limit(1)
    .get();

  if (usersSnap.empty) {
    res.status(403).json({error: "Email not pre-approved"});
    return;
  }

  const userId = usersSnap.docs[0].id;
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const rawSessionId = crypto.randomBytes(32).toString("base64url");
  const sessionIdHash = sha256Hex(rawSessionId);

  const sessionDoc: WebSessionDoc = {
    userId,
    expiresAt: Timestamp.fromMillis(nowMs + SESSION_TTL_MS),
    lastAuthAt: Timestamp.fromMillis(nowMs),
    createdAt: Timestamp.fromMillis(nowMs),
  };

  await deps.db.collection("web_sessions").doc(sessionIdHash).set(sessionDoc);

  logAction("auth.google_signin", {userId});
  res.setHeader(
    "Set-Cookie",
    `__session=${rawSessionId}; HttpOnly; Secure; SameSite=Lax; ` +
      "Path=/; Max-Age=2592000"
  );
  res.status(200).json({status: "authenticated"});
}
