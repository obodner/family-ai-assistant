import * as crypto from "crypto";
import {GoogleGenAI} from "@google/genai";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  PushSubscriptionDoc,
  ResearchDocType,
  ResearchJobDoc,
  ResearchSource,
  SessionMessage,
  UpdateDocumentRequestSchema,
  UserDocumentDoc,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {
  buildUsageAuditFields,
  extractTokenUsage,
  TokenUsage,
} from "../utils/costCalculator.js";
import {recordMonthlyUsageAndCheckAlerts} from "../utils/budgetTracker.js";
import {stripAllUrls} from "../utils/promptSafety.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";

const DAILY_RESEARCH_QUOTA = 3;
const RESEARCH_JOB_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_DOC_CHARS = 30000;

export interface ResearchTaskPayload {
  userId: string;
  jobId: string;
}

export interface ResearchApiDeps extends MagicLinkDeps {
  db: Firestore;
  enqueueResearchJob: (payload: ResearchTaskPayload) => Promise<void>;
}

export interface ResearchWorkerDeps {
  db: Firestore;
  projectId: string;
  vertexLocation?: string;
  vertexModel?: string;
  nowMs?: () => number;
  runGroundedResearch?: (
    brief: string,
    docType: ResearchDocType
  ) => Promise<{content: string; sources: ResearchSource[]}>;
  sendWebPush?: (
    sub: PushSubscriptionDoc,
    payload: string
  ) => Promise<void>;
}

/**
 * Creates a pending research job (never runs research inline).
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner userId.
 * @param {string} title Document title.
 * @param {string} brief User-approved research brief (zero private data).
 * @param {ResearchDocType} docType Document type.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<string>} Created jobId.
 */
export async function createPendingResearchJob(
  db: Firestore,
  userId: string,
  title: string,
  brief: string,
  docType: ResearchDocType,
  nowMs: number = Date.now()
): Promise<string> {
  const jobId = crypto.randomUUID();
  const docData: ResearchJobDoc = {
    userId,
    title,
    brief,
    docType,
    status: "pending",
    createdAt: Timestamp.fromMillis(nowMs),
    expiresAt: Timestamp.fromMillis(nowMs + RESEARCH_JOB_TTL_MS),
  };
  await db.collection("research_jobs").doc(jobId).set(docData);
  logAction("research.proposed", {userId, jobId});
  return jobId;
}

/**
 * Lists open (pending or running) research jobs for a user.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Target userId.
 * @return {Promise<Array<object>>} Open research jobs.
 */
export async function listOpenResearchJobs(
  db: Firestore,
  userId: string
): Promise<
  Array<{
    jobId: string;
    title: string;
    brief: string;
    docType: ResearchDocType;
    status: string;
  }>
> {
  const [pendSnap, runSnap] = await Promise.all([
    db
      .collection("research_jobs")
      .where("userId", "==", userId)
      .where("status", "==", "pending")
      .get(),
    db
      .collection("research_jobs")
      .where("userId", "==", userId)
      .where("status", "==", "running")
      .get(),
  ]);

  return [...pendSnap.docs, ...runSnap.docs].map((d) => {
    const data = d.data() as ResearchJobDoc;
    return {
      jobId: d.id,
      title: data.title,
      brief: data.brief,
      docType: data.docType,
      status: data.status,
    };
  });
}

/**
 * POST /assistant/api/research/:jobId/start
 * Enforces daily (3/day) and concurrency (1 running) quotas, marks job
 * running, and enqueues processResearchJobTask.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {ResearchApiDeps} deps Dependencies.
 * @param {string} jobId Research job ID.
 * @return {Promise<void>}
 */
export async function handleStartResearchJob(
  req: Request,
  res: Response,
  deps: ResearchApiDeps,
  jobId: string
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
  const todayYmd = new Date(nowMs).toISOString().slice(0, 10);
  const jobRef = deps.db.collection("research_jobs").doc(jobId);
  const runtimeRef = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("runtime")
    .doc("state");

  const runningSnap = await deps.db
    .collection("research_jobs")
    .where("userId", "==", session.userId)
    .where("status", "==", "running")
    .get();
  if (!runningSnap.empty) {
    res.status(409).json({error: "A research job is already running"});
    return;
  }

  let errorStatus = 0;
  let errorMsg = "";
  let jobTitle = "";

  await deps.db.runTransaction(async (tx) => {
    const [jobSnap, rtSnap] = await Promise.all([
      tx.get(jobRef),
      tx.get(runtimeRef),
    ]);
    if (!jobSnap.exists) {
      errorStatus = 404;
      errorMsg = "Not found";
      return;
    }
    const job = jobSnap.data() as ResearchJobDoc;
    if (job.userId !== session.userId) {
      errorStatus = 403;
      errorMsg = "Forbidden";
      return;
    }
    if (job.status !== "pending") {
      errorStatus = 409;
      errorMsg = "Job not pending";
      return;
    }
    const rt = rtSnap.exists ?
      (rtSnap.data() as {
        researchDate?: string;
        researchCountToday?: number;
      }) :
      {};
    const count =
      rt.researchDate === todayYmd ? (rt.researchCountToday ?? 0) : 0;
    if (count >= DAILY_RESEARCH_QUOTA) {
      errorStatus = 429;
      errorMsg = "Daily research limit reached (3/day)";
      return;
    }

    tx.update(jobRef, {status: "running"});
    jobTitle = job.title;
    tx.set(
      runtimeRef,
      {researchDate: todayYmd, researchCountToday: count + 1},
      {merge: true}
    );
  });

  if (errorStatus) {
    res.status(errorStatus).json({error: errorMsg});
    return;
  }

  await deps.enqueueResearchJob({userId: session.userId, jobId});
  logAction("research.started", {userId: session.userId, jobId});

  // Append a permanent chat message letting the user know it may take a while
  const sessionRef = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("sessions")
    .doc("active");
  const sSnap = await sessionRef.get();
  const existing = sSnap.exists ?
    ((sSnap.data()?.messages as SessionMessage[] | undefined) ?? []) :
    [];
  const startedMsg: SessionMessage = {
    role: "model",
    content:
      `קיבלתי! המחקר עבור "${jobTitle}" עשוי לקחת 2–3 דקות. ` +
      "אשלח לך התראה ברגע שהמסמך יהיה מוכן.",
    timestamp: Timestamp.fromMillis(nowMs),
  };
  await sessionRef.set(
    {messages: [...existing, startedMsg].slice(-100)},
    {merge: true}
  );

  res.status(202).json({status: "running", jobId});
}

/**
 * POST /assistant/api/research/:jobId/reject
 * Marks a pending research job as rejected.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} jobId Research job ID.
 * @return {Promise<void>}
 */
export async function handleRejectResearchJob(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  jobId: string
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

  const ref = deps.db.collection("research_jobs").doc(jobId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }
  const job = snap.data() as ResearchJobDoc;
  if (job.userId !== session.userId) {
    res.status(403).json({error: "Forbidden"});
    return;
  }
  await ref.update({status: "rejected"});
  res.status(200).json({status: "rejected"});
}

/**
 * Default isolated Vertex AI grounded research call (zero private tools/data).
 * @param {string} projectId GCP project ID.
 * @param {string} location Vertex AI location (eu).
 * @param {string} model Model ID.
 * @param {string} brief User-confirmed brief.
 * @param {ResearchDocType} docType Document type.
 * @return {Promise<object>} Structured markdown content and https sources.
 */
async function defaultGroundedResearch(
  projectId: string,
  location: string,
  model: string,
  brief: string,
  docType: ResearchDocType
): Promise<{content: string; sources: ResearchSource[]; usage?: TokenUsage}> {
  const ai = new GoogleGenAI({vertexai: true, project: projectId, location});
  const prompt = [
    `Create a well-structured, detailed ${docType} document in the same ` +
      "language as the brief (Hebrew or English).",
    "Use clean Markdown headings (##, ###), bullet lists, and **bold** " +
      "key points. Do NOT include raw HTML, images, or URLs in the prose.",
    `Brief: ${brief}`,
  ].join("\n\n");

  const response = await ai.models.generateContent({
    model,
    contents: [{role: "user", parts: [{text: prompt}]}],
    config: {tools: [{googleSearch: {}}]},
  });

  const chunks =
    response.candidates?.[0]?.groundingMetadata?.groundingChunks ?? [];
  const sources: ResearchSource[] = [];
  const seen = new Set<string>();
  for (const ch of chunks) {
    const uri = ch.web?.uri;
    if (uri && uri.startsWith("https://") && !seen.has(uri)) {
      seen.add(uri);
      sources.push({
        title: (ch.web?.title || uri).slice(0, 120),
        url: uri,
      });
      if (sources.length >= 10) break;
    }
  }

  return {
    content: response.text ?? "",
    sources,
    usage: extractTokenUsage(response.usageMetadata),
  };
}

/**
 * Executes an isolated async research job and saves the rich-text document.
 * @param {ResearchWorkerDeps} deps Worker dependencies.
 * @param {ResearchTaskPayload} payload Job payload.
 * @return {Promise<string>} Created document ID.
 */
export async function processResearchJob(
  deps: ResearchWorkerDeps,
  payload: ResearchTaskPayload
): Promise<string> {
  const startedAt = Date.now();
  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  const {userId, jobId} = payload;
  const jobRef = deps.db.collection("research_jobs").doc(jobId);
  const jobSnap = await jobRef.get();

  if (!jobSnap.exists) {
    throw new Error("JOB_NOT_FOUND");
  }
  const job = jobSnap.data() as ResearchJobDoc;
  if (job.userId !== userId || job.status !== "running") {
    throw new Error("JOB_NOT_RUNNING");
  }

  try {
    const location =
      deps.vertexLocation || process.env.VERTEX_LOCATION || "eu";
    const model =
      deps.vertexModel || process.env.VERTEX_MODEL_ID || "gemini-4-hydrogen";

    const raw: {
      content: string;
      sources: ResearchSource[];
      usage?: TokenUsage;
    } = deps.runGroundedResearch ?
      await deps.runGroundedResearch(job.brief, job.docType) :
      await defaultGroundedResearch(
        deps.projectId,
        location,
        model,
        job.brief,
        job.docType
      );

    const safeBody = stripAllUrls(raw.content).slice(0, MAX_DOC_CHARS);
    const disclaimer =
      "\n\n---\nהערה: מחירים, שעות פתיחה וזמינות עשויים להשתנות ויש לאמתם " +
      "מול הספקים.";
    const content = `${safeBody}${disclaimer}`;
    const safeSources = raw.sources.filter((s) =>
      s.url.startsWith("https://")
    );

    const docId = crypto.randomUUID();
    const docData: UserDocumentDoc = {
      title: job.title,
      docType: job.docType,
      content,
      sources: safeSources,
      createdAt: Timestamp.fromMillis(nowMs),
      updatedAt: Timestamp.fromMillis(nowMs),
    };

    const userRef = deps.db.collection("users").doc(userId);
    await userRef.collection("documents").doc(docId).set(docData);
    await jobRef.update({status: "completed", documentId: docId});

    // Notify in chat history
    const sessionRef = userRef.collection("sessions").doc("active");
    const sSnap = await sessionRef.get();
    const existing = sSnap.exists ?
      ((sSnap.data()?.messages as SessionMessage[] | undefined) ?? []) :
      [];
    const noteMsg: SessionMessage = {
      role: "model",
      content:
        `המסמך "${job.title}" מוכן! ניתן לצפות בו, לערוך ולהדפיס ` +
        "בלשונית מסמכים.",
      timestamp: Timestamp.fromMillis(nowMs),
    };
    await sessionRef.set(
      {messages: [...existing, noteMsg].slice(-100)},
      {merge: true}
    );

    if (deps.sendWebPush) {
      const subsSnap = await userRef.collection("push_subscriptions").get();
      const pushPayload = JSON.stringify({
        title: "העוזר האישי",
        body: "המסמך שלך מוכן",
      });
      for (const docSnap of subsSnap.docs) {
        const sub = docSnap.data() as PushSubscriptionDoc;
        try {
          await deps.sendWebPush(sub, pushPayload);
        } catch (err) {
          logger.warn("Research push failed", sanitizeError(err));
        }
      }
    }

    logAction("research.completed", {
      userId,
      jobId,
      docId,
      model,
      durationMs: Date.now() - startedAt,
      ...buildUsageAuditFields(model, raw.usage),
    });
    await recordMonthlyUsageAndCheckAlerts(deps.db, {
      userId,
      model,
      usage: raw.usage,
    });
    return docId;
  } catch (err) {
    await jobRef.update({status: "failed"});
    logAction("research.failed", {
      userId,
      jobId,
      reason: sanitizeError(err).name,
    }, "warn");
    throw err;
  }
}

/**
 * GET /assistant/api/documents
 * Lists all saved documents for the authenticated user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleListDocuments(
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
  const snap = await deps.db
    .collection("users")
    .doc(session.userId)
    .collection("documents")
    .get();

  const documents = snap.docs
    .map((d) => {
      const data = d.data() as UserDocumentDoc;
      return {
        docId: d.id,
        title: data.title,
        docType: data.docType,
        createdAtMs: data.createdAt.toMillis(),
        updatedAtMs: data.updatedAt.toMillis(),
      };
    })
    .sort((a, b) => b.updatedAtMs - a.updatedAtMs);

  res.status(200).json({documents});
}

/**
 * GET /assistant/api/documents/:docId
 * Returns a single saved document owned by the authenticated user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} docId Document ID.
 * @return {Promise<void>}
 */
export async function handleGetDocument(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  docId: string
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
    .collection("documents")
    .doc(docId)
    .get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }
  const data = snap.data() as UserDocumentDoc;
  res.status(200).json({
    docId: snap.id,
    title: data.title,
    docType: data.docType,
    content: data.content,
    sources: data.sources ?? [],
    createdAtMs: data.createdAt.toMillis(),
    updatedAtMs: data.updatedAt.toMillis(),
  });
}

/**
 * PATCH /assistant/api/documents/:docId
 * Updates title or content of a saved document owned by the user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} docId Document ID.
 * @return {Promise<void>}
 */
export async function handleUpdateDocument(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  docId: string
): Promise<void> {
  if (req.method !== "PATCH") {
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

  const parsed = UpdateDocumentRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const ref = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("documents")
    .doc(docId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }

  const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
  await ref.update({
    ...(parsed.data.title !== undefined ? {title: parsed.data.title} : {}),
    ...(parsed.data.content !== undefined ?
      {content: parsed.data.content} :
      {}),
    updatedAt: Timestamp.fromMillis(nowMs),
  });

  logAction("document.updated", {userId: session.userId, docId});
  res.status(200).json({status: "updated"});
}

/**
 * DELETE /assistant/api/documents/:docId
 * Deletes a saved document owned by the authenticated user.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {MagicLinkDeps} deps Dependencies.
 * @param {string} docId Document ID.
 * @return {Promise<void>}
 */
export async function handleDeleteDocument(
  req: Request,
  res: Response,
  deps: MagicLinkDeps,
  docId: string
): Promise<void> {
  if (req.method !== "DELETE") {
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

  const ref = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("documents")
    .doc(docId);
  const snap = await ref.get();
  if (!snap.exists) {
    res.status(404).json({error: "Not found"});
    return;
  }

  await ref.delete();
  logAction("document.deleted", {userId: session.userId, docId});
  res.status(200).json({status: "deleted"});
}
