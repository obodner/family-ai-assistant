import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {OAuth2Client} from "google-auth-library";
import {
  FieldProvenanceEntry,
  GoogleOAuthSecret,
  PendingActionTool,
  TraceDoc,
  TraceOutboundEvent,
  TraceSource,
  TraceSourceKind,
  TraceStep,
  UserPreferences,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {decryptToken, KmsClientLike} from "../utils/kms.js";
import {sanitizeError} from "../utils/sanitize.js";
import {MagicLinkDeps, resolveSession} from "./magicLink.js";

export interface TraceApiDeps extends MagicLinkDeps {
  db: Firestore;
  clientId: string;
  clientSecret: string;
  kmsClient?: KmsClientLike;
  fetchFn?: typeof fetch;
  getAccessToken?: (refreshToken: string) => Promise<string>;
}

const SOURCE_PREFIX: Record<TraceSourceKind, string> = {
  gmail_search: "ms",
  gmail_thread: "m",
  calendar_window: "c",
  tasks_list: "t",
  drive_list: "dl",
  drive_file: "d",
  web_search: "w",
  attachment: "a",
};

/**
 * Deterministic per-turn Black Box trace recorder.
 * Records only code-verified tool facts, source handles, outbound payloads,
 * and negative transparency — never raw external content.
 */
export class TraceRecorder {
  readonly userId: string;
  readonly turnId: string;
  readonly nowMs: number;
  readonly permissionSnapshot: TraceDoc["permissionSnapshot"];
  readonly sources: TraceSource[] = [];
  readonly steps: TraceStep[] = [];
  readonly outboundEvents: TraceOutboundEvent[] = [];
  private readonly usedServices = new Set<
    "gmail" | "calendar" | "tasks" | "drive"
  >();
  private readonly counters: Record<string, number> = {};
  readExternalData = false;
  suspiciousContentDetected = false;
  suspiciousSnippet?: string;

  /**
   * @param {string} userId Verified owner userId.
   * @param {string} turnId Unique turn/message ID.
   * @param {Partial<UserPreferences>} prefs User permission snapshot.
   * @param {number} [nowMs] Current epoch ms.
   */
  constructor(
    userId: string,
    turnId: string,
    prefs: Partial<UserPreferences>,
    nowMs = Date.now()
  ) {
    this.userId = userId;
    this.turnId = turnId;
    this.nowMs = nowMs;
    this.permissionSnapshot = {
      gmailLevel: prefs.gmailLevel ?? (prefs.gmailEnabled ? "read" : "off"),
      calendarLevel:
        prefs.calendarLevel ?? (prefs.calendarEnabled ? "read" : "off"),
      tasksLevel: prefs.tasksLevel ?? (prefs.tasksEnabled ? "read" : "off"),
      driveLevel: prefs.driveLevel ?? (prefs.driveEnabled ? "read" : "off"),
      familySharedEnabled: Boolean(prefs.familySharedEnabled),
    };
  }

  /**
   * Marks a Google service as accessed during this turn.
   * @param {"gmail"|"calendar"|"tasks"|"drive"} service Service key.
   */
  markServiceUsed(service: "gmail" | "calendar" | "tasks" | "drive"): void {
    this.usedServices.add(service);
  }

  /**
   * Registers a deterministic source handle (e.g., "m1", "c1", "d1").
   * @param {TraceSourceKind} kind Source kind.
   * @param {string} labelHe Short Hebrew label.
   * @param {object} [opts] Optional externalId, count, isExternal.
   * @return {string} Assigned sourceId.
   */
  addSource(
    kind: TraceSourceKind,
    labelHe: string,
    opts: {externalId?: string; count?: number; isExternal?: boolean} = {}
  ): string {
    const prefix = SOURCE_PREFIX[kind];
    const next = (this.counters[prefix] ?? 0) + 1;
    this.counters[prefix] = next;
    const sourceId = `${prefix}${next}`;
    const isExternal = opts.isExternal ?? true;
    if (isExternal) {
      this.readExternalData = true;
    }
    this.sources.push({
      sourceId,
      kind,
      labelHe,
      ...(opts.externalId ? {externalId: opts.externalId} : {}),
      ...(opts.count !== undefined ? {count: opts.count} : {}),
      isExternal,
    });
    return sourceId;
  }

  /**
   * Appends a deterministic code fact step.
   * @param {string} kind Step category.
   * @param {string} labelHe Hebrew description.
   * @param {string[]} [sourceIds] Associated source IDs.
   */
  addStep(
    kind: TraceStep["kind"],
    labelHe: string,
    sourceIds?: string[]
  ): void {
    this.steps.push({
      kind,
      labelHe,
      ...(sourceIds && sourceIds.length > 0 ? {sourceIds} : {}),
      timestampMs: Date.now(),
    });
  }

  /**
   * Records an outbound payload leaving the user's private context.
   * @param {string} target Destination service.
   * @param {string} labelHe Hebrew label.
   * @param {string} payloadPreview Truncated outbound text.
   */
  addOutbound(
    target: TraceOutboundEvent["target"],
    labelHe: string,
    payloadPreview: string
  ): void {
    this.outboundEvents.push({
      target,
      labelHe,
      payloadPreview: payloadPreview.slice(0, 300),
    });
  }

  /**
   * Flags suspicious instruction-like text detected in external content.
   * @param {string} snippet Short safe excerpt.
   */
  markSuspicious(snippet: string): void {
    this.suspiciousContentDetected = true;
    this.suspiciousSnippet = snippet.slice(0, 140);
    this.addStep(
      "radar",
      `בתוכן חיצוני נמצא משפט שנראה כהוראה ("${this.suspiciousSnippet}"). ` +
        "התעלמתי ממנו."
    );
  }

  /**
   * Builds the Negative Transparency list for unused/disabled services.
   * @return {string[]} Hebrew labels of unaccessed services.
   */
  buildNegativeServices(): string[] {
    const neg: string[] = [];
    const checks: Array<{
      key: "gmail" | "calendar" | "tasks" | "drive";
      label: string;
      level: string;
    }> = [
      {
        key: "gmail",
        label: "מייל",
        level: this.permissionSnapshot.gmailLevel,
      },
      {
        key: "calendar",
        label: "יומן",
        level: this.permissionSnapshot.calendarLevel,
      },
      {
        key: "tasks",
        label: "משימות",
        level: this.permissionSnapshot.tasksLevel,
      },
      {
        key: "drive",
        label: "דרייב",
        level: this.permissionSnapshot.driveLevel,
      },
    ];
    for (const c of checks) {
      if (!this.usedServices.has(c.key)) {
        const status = c.level === "off" ? "כבוי" : "לא נדרש בתור זה";
        neg.push(`${c.label} (${status})`);
      }
    }
    return neg;
  }

  /**
   * Computes deterministic per-field provenance for a proposed pending action.
   * @param {PendingActionTool} toolName Proposed tool.
   * @return {object} Provenance map and primarySourceId.
   */
  buildFieldProvenance(toolName: PendingActionTool): {
    fieldProvenance: Record<string, FieldProvenanceEntry>;
    primarySourceId?: string;
  } {
    const emailSrc =
      this.sources.find((s) => s.kind === "gmail_thread") ??
      this.sources.find((s) => s.kind === "gmail_search");
    const attSrc = this.sources.find((s) => s.kind === "attachment");
    const driveSrc = this.sources.find((s) => s.kind === "drive_file");
    const webSrc = this.sources.find((s) => s.kind === "web_search");

    const extSrc = emailSrc ?? attSrc ?? driveSrc ?? webSrc;
    const extOrigin: FieldProvenanceEntry["origin"] = emailSrc ?
      "external_email" :
      attSrc ?
        "external_attachment" :
        driveSrc ?
          "external_drive" :
          webSrc ?
            "external_web" :
            "user_prompt";
    const extLabel = emailSrc ?
      "מהמייל" :
      attSrc ?
        "מקובץ מצורף" :
        driveSrc ?
          "מ-Drive" :
          webSrc ?
            "מחיפוש ברשת" :
            "מההודעה שלך";

    const prov: Record<string, FieldProvenanceEntry> = {};
    const extSourceIdProp = extSrc?.sourceId ?
      {sourceId: extSrc.sourceId} :
      {};
    if (toolName === "create_event" || toolName === "update_event") {
      prov.title = {
        ...extSourceIdProp,
        origin: extOrigin,
        labelHe: extLabel,
      };
      prov.time = {
        ...extSourceIdProp,
        origin: extOrigin,
        labelHe: extLabel,
      };
      prov.calendar = {
        origin: "user_settings",
        labelHe: "מההגדרות שלך",
      };
    } else if (toolName === "create_task" || toolName === "update_task") {
      prov.title = {
        ...extSourceIdProp,
        origin: extOrigin,
        labelHe: extLabel,
      };
      prov.due = {
        ...extSourceIdProp,
        origin: extOrigin,
        labelHe: extLabel,
      };
    } else if (toolName === "add_expense_receipt") {
      const receiptOrigin: FieldProvenanceEntry = {
        ...(attSrc?.sourceId ? {sourceId: attSrc.sourceId} : {}),
        origin: "external_attachment",
        labelHe: "מהקבלה שצורפה",
      };
      prov.vendor = receiptOrigin;
      prov.amount = receiptOrigin;
      prov.date = receiptOrigin;
      prov.sheet = {origin: "user_settings", labelHe: "מההגדרות שלך"};
    }
    return {
      fieldProvenance: prov,
      ...(extSrc?.sourceId ? {primarySourceId: extSrc.sourceId} : {}),
    };
  }

  /**
   * Builds a compact Hebrew source pill summary string.
   * @return {string} Short summary or empty string.
   */
  buildSourceSummary(): string {
    const parts: string[] = [];
    const emailReads = this.sources.filter(
      (s) => s.kind === "gmail_thread"
    ).length;
    const emailSearches = this.sources.filter(
      (s) => s.kind === "gmail_search"
    ).length;
    const hasCal = this.sources.some((s) => s.kind === "calendar_window");
    const hasTasks = this.sources.some((s) => s.kind === "tasks_list");
    const hasDrive = this.sources.some(
      (s) => s.kind === "drive_file" || s.kind === "drive_list"
    );
    const hasWeb = this.sources.some((s) => s.kind === "web_search");
    const hasAtt = this.sources.some((s) => s.kind === "attachment");

    if (emailReads > 0) {
      parts.push(emailReads === 1 ? "מייל אחד" : `${emailReads} מיילים`);
    } else if (emailSearches > 0) {
      parts.push("חיפוש במייל");
    }
    if (hasCal) parts.push("יומן");
    if (hasTasks) parts.push("משימות");
    if (hasDrive) parts.push("Drive");
    if (hasWeb) parts.push("חיפוש ברשת");
    if (hasAtt) parts.push("קובץ מצורף");
    return parts.join(" · ");
  }

  /**
   * Persists the trace document to users/{userId}/traces/{turnId}.
   * @param {Firestore} db Firestore instance.
   * @param {number} retentionDays User's chatRetentionDays setting.
   * @param {string} [modelExplanation] Optional unverified model explanation.
   */
  async save(
    db: Firestore,
    retentionDays = 90,
    modelExplanation?: string
  ): Promise<void> {
    const ttlMs =
      retentionDays > 0 ? retentionDays * 86400_000 : 3600_000;
    const doc: TraceDoc = {
      userId: this.userId,
      turnId: this.turnId,
      createdAt: Timestamp.fromMillis(this.nowMs),
      expiresAt: Timestamp.fromMillis(this.nowMs + ttlMs),
      permissionSnapshot: this.permissionSnapshot,
      sources: this.sources,
      steps: this.steps,
      outboundEvents: this.outboundEvents,
      negativeServices: this.buildNegativeServices(),
      securityFlags: {
        readExternalData: this.readExternalData,
        suspiciousContentDetected: this.suspiciousContentDetected,
        ...(this.suspiciousSnippet ?
          {suspiciousSnippet: this.suspiciousSnippet} :
          {}),
      },
      ...(modelExplanation ? {modelExplanation} : {}),
    };
    await db
      .collection("users")
      .doc(this.userId)
      .collection("traces")
      .doc(this.turnId)
      .set(doc);
  }
}

/**
 * Deletes all Black Box traces for a user (used on chat clear / OAuth
 * disconnect).
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 */
export async function purgeUserTraces(
  db: Firestore,
  userId: string
): Promise<void> {
  const snap = await db
    .collection("users")
    .doc(userId)
    .collection("traces")
    .limit(500)
    .get();
  if (snap.empty) return;
  await Promise.all(
    snap.docs.map((d) => d.ref.delete().catch(() => undefined))
  );
  logAction("trace.purged_all", {userId, resultCount: snap.size});
}

/**
 * GET /assistant/api/traces/:turnId
 * Returns the owner's Black Box trace for a specific turn.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} turnId Turn ID.
 */
export async function handleGetTrace(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  turnId: string
): Promise<void> {
  if (!req.method || req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }
  if (!/^[a-zA-Z0-9_-]{4,128}$/.test(turnId)) {
    res.status(400).json({error: "Invalid turnId"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("traces")
    .doc(turnId)
    .get();
  if (!snap.exists) {
    res.status(404).json({error: "Trace not found"});
    return;
  }

  const data = snap.data() as TraceDoc;
  res.setHeader("Cache-Control", "no-store");
  res.status(200).json({
    turnId: data.turnId,
    createdAtMs: data.createdAt.toMillis(),
    permissionSnapshot: data.permissionSnapshot,
    sources: data.sources,
    steps: data.steps,
    outboundEvents: data.outboundEvents,
    negativeServices: data.negativeServices,
    securityFlags: data.securityFlags,
    modelExplanation: data.modelExplanation ?? null,
  });
}

/**
 * GET /assistant/api/traces/:turnId/source/:sourceId
 * Live-fetches source metadata (e.g. Gmail From/Subject/Snippet or Drive file
 * name/link) on demand using the owner's KMS-decrypted OAuth token.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {TraceApiDeps} deps Dependencies.
 * @param {string} turnId Trace turn ID.
 * @param {string} sourceId Source handle ID (e.g. "m1").
 */
export async function handleGetTraceSourcePreview(
  req: Request,
  res: Response,
  deps: TraceApiDeps,
  turnId: string,
  sourceId: string
): Promise<void> {
  if (!req.method || req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }
  if (
    !/^[a-zA-Z0-9_-]{4,128}$/.test(turnId) ||
    !/^[a-zA-Z0-9_-]{1,20}$/.test(sourceId)
  ) {
    res.status(400).json({error: "Invalid parameters"});
    return;
  }

  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("traces")
    .doc(turnId)
    .get();
  if (!snap.exists) {
    res.status(404).json({error: "Trace not found"});
    return;
  }
  const trace = snap.data() as TraceDoc;
  const source = trace.sources.find((s) => s.sourceId === sourceId);
  if (!source) {
    res.status(404).json({error: "Source not found"});
    return;
  }

  if (!source.externalId) {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      sourceId: source.sourceId,
      kind: source.kind,
      labelHe: source.labelHe,
      count: source.count ?? null,
    });
    return;
  }

  try {
    const secretSnap = await deps.db
      .collection("users")
      .doc(session.userId)
      .collection("secrets")
      .doc("google_oauth")
      .get();
    const secret = secretSnap.exists ?
      (secretSnap.data() as GoogleOAuthSecret) :
      null;
    if (!secret || secret.needsReconnect || !secret.encryptedRefreshToken) {
      res.status(403).json({error: "NEEDS_RECONNECT"});
      return;
    }

    const refreshToken = await decryptToken(
      secret.encryptedRefreshToken,
      session.userId,
      deps.kmsClient
    );
    const accessToken = deps.getAccessToken ?
      await deps.getAccessToken(refreshToken) :
      await (async () => {
        const client = new OAuth2Client(deps.clientId, deps.clientSecret);
        client.setCredentials({refresh_token: refreshToken});
        const tok = await client.getAccessToken();
        return tok.token || "";
      })();
    if (!accessToken) {
      res.status(503).json({error: "EMPTY_ACCESS_TOKEN"});
      return;
    }

    const fetchImpl = deps.fetchFn ?? fetch;
    const authHeader = {Authorization: `Bearer ${accessToken}`};

    if (source.kind === "gmail_thread") {
      const encId = encodeURIComponent(source.externalId);
      const r = await fetchImpl(
        `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encId}` +
          "?format=metadata&metadataHeaders=Subject" +
          "&metadataHeaders=From&metadataHeaders=Date",
        {headers: authHeader}
      );
      if (!r.ok) {
        res.status(502).json({error: `GMAIL_HTTP_${r.status}`});
        return;
      }
      const data = (await r.json()) as {
        messages?: Array<{
          snippet?: string;
          payload?: {headers?: Array<{name?: string; value?: string}>};
        }>;
      };
      const first = data.messages?.[0];
      const hdrs = first?.payload?.headers ?? [];
      const getHdr = (n: string) =>
        hdrs.find((h) => h.name?.toLowerCase() === n)?.value ?? "";
      res.setHeader("Cache-Control", "no-store");
      logAction("trace.source_previewed", {userId: session.userId});
      res.status(200).json({
        sourceId: source.sourceId,
        kind: source.kind,
        from: getHdr("from").slice(0, 150),
        subject: getHdr("subject").slice(0, 200),
        date: getHdr("date").slice(0, 80),
        snippet: (first?.snippet ?? "").slice(0, 250),
      });
      return;
    }

    if (source.kind === "drive_file") {
      const encId = encodeURIComponent(source.externalId);
      const r = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encId}` +
          "?fields=id,name,webViewLink,modifiedTime",
        {headers: authHeader}
      );
      if (!r.ok) {
        res.status(502).json({error: `DRIVE_HTTP_${r.status}`});
        return;
      }
      const meta = (await r.json()) as {
        name?: string;
        webViewLink?: string;
        modifiedTime?: string;
      };
      res.setHeader("Cache-Control", "no-store");
      logAction("trace.source_previewed", {userId: session.userId});
      res.status(200).json({
        sourceId: source.sourceId,
        kind: source.kind,
        name: (meta.name ?? "").slice(0, 150),
        webViewLink: meta.webViewLink ?? "",
        modifiedTime: meta.modifiedTime ?? "",
      });
      return;
    }

    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      sourceId: source.sourceId,
      kind: source.kind,
      labelHe: source.labelHe,
    });
  } catch (err) {
    logAction(
      "tool.error",
      {userId: session.userId, ...sanitizeError(err)},
      "warn"
    );
    res.status(500).json({error: "Failed to load source preview"});
  }
}
