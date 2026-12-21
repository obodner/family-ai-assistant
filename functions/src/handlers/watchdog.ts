import {Firestore} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  WatchdogCreditStatusUpdateSchema,
  WatchdogDisputeDraftRequestSchema,
} from "../types/schema.js";
import {
  listOpenWatchdogCredits,
  updateWatchdogCreditStatus,
} from "../services/watchdogService.js";
import {buildDisputeDraftText} from "../utils/watchdogRules.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";

export interface WatchdogApiDeps extends MagicLinkDeps {
  db: Firestore;
}

/**
 * POST /assistant/api/watchdog/dispute-draft
 * Generates a polite Hebrew dispute message draft (never auto-sends).
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {WatchdogApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleWatchdogDisputeDraft(
  req: Request,
  res: Response,
  deps: WatchdogApiDeps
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
  const parsed = WatchdogDisputeDraftRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }
  const draft = buildDisputeDraftText(parsed.data);
  res.status(200).json({draft});
}

/**
 * GET /assistant/api/watchdog/credits
 * Lists open unapplied credit notes for the signed-in user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {WatchdogApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleListWatchdogCredits(
  req: Request,
  res: Response,
  deps: WatchdogApiDeps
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
  const credits = await listOpenWatchdogCredits(deps.db, session.userId);
  res.status(200).json({credits});
}

/**
 * POST /assistant/api/watchdog/credits/:creditId/status
 * Updates an open credit note status (applied / dismissed / open).
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {WatchdogApiDeps} deps Dependencies.
 * @param {string} creditId Credit note document ID.
 * @return {Promise<void>}
 */
export async function handleUpdateWatchdogCreditStatus(
  req: Request,
  res: Response,
  deps: WatchdogApiDeps,
  creditId: string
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
  const parsed = WatchdogCreditStatusUpdateSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }
  const ok = await updateWatchdogCreditStatus(
    deps.db,
    session.userId,
    creditId,
    parsed.data.status,
    parsed.data.appliedToInvoiceId
  );
  if (!ok) {
    res.status(404).json({error: "Not Found"});
    return;
  }
  res.status(200).json({status: parsed.data.status, creditId});
}
