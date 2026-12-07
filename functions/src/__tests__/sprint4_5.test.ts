import {Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {sha256Hex} from "../handlers/magicLink.js";
import {
  handleDeleteDocument,
  handleGetDocument,
  handleStartResearchJob,
  handleUpdateDocument,
  processResearchJob,
} from "../handlers/research.js";
import {handleVoiceTranscribe} from "../handlers/voice.js";
import {executeWorkspaceTool} from "../tools/workspaceTools.js";

const PORTAL_ORIGIN = "https://assistant.mytiktak.com";
const NOW_MS = 1_700_000_000_000;

interface MockRes {
  statusCode: number;
  body: unknown;
  status: (code: number) => MockRes;
  json: (data: unknown) => MockRes;
}

/**
 * Creates a mock Express response.
 * @return {MockRes} Mock response.
 */
function createMockRes(): MockRes {
  return {
    statusCode: 200,
    body: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return this;
    },
  };
}

/**
 * Creates a mock Request.
 * @param {object} opts Request options.
 * @return {Request} Mock Request.
 */
function createMockReq(opts: {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
}): Request {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  return {
    method: opts.method ?? "POST",
    body: opts.body ?? {},
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

/**
 * Creates an in-memory Firestore mock for Phase 4 & 5 tests.
 * @return {object} Mock Firestore and store map.
 */
function createInMemoryDb() {
  const store = new Map<string, Record<string, unknown>>();

  const makeDocRef = (path: string) => ({
    path,
    async get() {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        id: path.split("/").pop() || "",
        data: () => data,
      };
    },
    async set(data: Record<string, unknown>, opts?: {merge?: boolean}) {
      if (opts?.merge && store.has(path)) {
        store.set(path, {...store.get(path), ...data});
      } else {
        store.set(path, {...data});
      }
    },
    async update(data: Record<string, unknown>) {
      const cur = store.get(path) ?? {};
      store.set(path, {...cur, ...data});
    },
    async delete() {
      store.delete(path);
    },
    collection(subCol: string) {
      return makeCollection(`${path}/${subCol}`);
    },
  });

  const makeCollection = (prefix: string) => {
    const filters: Array<{field: string; op: string; value: unknown}> = [];
    const queryObj = {
      doc(id: string) {
        return makeDocRef(`${prefix}/${id}`);
      },
      where(field: string, op: string, value: unknown) {
        filters.push({field, op, value});
        return queryObj;
      },
      async get() {
        const docs: Array<{
          id: string;
          ref: ReturnType<typeof makeDocRef>;
          data: () => Record<string, unknown>;
        }> = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`)) continue;
          const rest = k.slice(prefix.length + 1);
          if (rest.includes("/")) continue;
          const matches = filters.every((f) => v[f.field] === f.value);
          if (matches) {
            docs.push({id: rest, ref: makeDocRef(k), data: () => v});
          }
        }
        return {size: docs.length, empty: docs.length === 0, docs};
      },
    };
    return queryObj;
  };

  const db = {
    collection(name: string) {
      return makeCollection(name);
    },
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: {merge?: boolean}
        ) => void;
        update: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => void;
      }) => Promise<T>
    ) {
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: {merge?: boolean}
        ) => {
          if (opts?.merge && store.has(ref.path)) {
            store.set(ref.path, {...store.get(ref.path), ...data});
          } else {
            store.set(ref.path, {...data});
          }
        },
        update: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => {
          const cur = store.get(ref.path) ?? {};
          store.set(ref.path, {...cur, ...data});
        },
      };
      return fn(tx);
    },
  };

  return {db, store};
}

describe("Phase 4: Voice Input Transcription", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enforces 120s limit, 30m daily quota, and logs zero transcript text",
    async () => {
      const {db, store} = createInMemoryDb();
      const sessA = "a".repeat(40);
      store.set(`web_sessions/${sha256Hex(sessA)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const secretTranscript = "Send my secret bank password";
      const voiceDeps = {
        db: db as never,
        projectId: "familyai-assistant",
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
        transcribeAudio: async () => secretTranscript,
      };

      // >120s rejected with 400
      const tooLongRes = createMockRes();
      await handleVoiceTranscribe(
        createMockReq({
          body: {
            audioBase64: "A".repeat(32),
            mimeType: "audio/mp4",
            durationSec: 121,
          },
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        tooLongRes as unknown as Response,
        voiceDeps
      );
      expect(tooLongRes.statusCode).toBe(400);

      // Valid 60s clip -> 200 + transcript
      const okRes = createMockRes();
      await handleVoiceTranscribe(
        createMockReq({
          body: {
            audioBase64: "A".repeat(32),
            mimeType: "audio/mp4",
            durationSec: 60,
          },
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        okRes as unknown as Response,
        voiceDeps
      );
      expect(okRes.statusCode).toBe(200);
      expect(okRes.body).toEqual({transcript: secretTranscript});

      // Exceeding 30m (1800s) daily quota -> 429
      store.set("users/userA/runtime/state", {
        voiceDate: new Date(NOW_MS).toISOString().slice(0, 10),
        voiceSecondsToday: 1780,
      });
      const quotaRes = createMockRes();
      await handleVoiceTranscribe(
        createMockReq({
          body: {
            audioBase64: "A".repeat(32),
            mimeType: "audio/mp4",
            durationSec: 30,
          },
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        quotaRes as unknown as Response,
        voiceDeps
      );
      expect(quotaRes.statusCode).toBe(429);

      const allLogs = [
        ...vi.mocked(logger.info).mock.calls,
        ...vi.mocked(logger.warn).mock.calls,
      ]
        .map((c) => JSON.stringify(c))
        .join("\n");
      expect(allLogs).not.toContain(secretTranscript);
    });
});

describe("Phase 5: Research Jobs & Documents CRUD", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("enforces 3/day & 1-concurrent limits, strips URLs, & runs CRUD",
    async () => {
      const {db, store} = createInMemoryDb();
      const sessA = "a".repeat(40);
      store.set(`web_sessions/${sha256Hex(sessA)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const propJson = await executeWorkspaceTool(
        {db: db as never, clientId: "cid", clientSecret: "csec"},
        "userA",
        "propose_research_job",
        {
          title: "Rome Trip",
          brief: "Rome 4 days in March, 2 adults, mid budget",
          docType: "trip_plan",
        }
      );
      const {jobId} = JSON.parse(propJson) as {jobId: string};

      const enqueued: unknown[] = [];
      const apiDeps = {
        db: db as never,
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
        enqueueResearchJob: async (p: unknown) => {
          enqueued.push(p);
        },
      };

      const startRes = createMockRes();
      await handleStartResearchJob(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        startRes as unknown as Response,
        apiDeps,
        jobId
      );
      expect(startRes.statusCode).toBe(202);
      expect(enqueued).toHaveLength(1);

      // Concurrent job blocked -> 409
      const prop2 = JSON.parse(
        await executeWorkspaceTool(
          {db: db as never, clientId: "cid", clientSecret: "csec"},
          "userA",
          "propose_research_job",
          {title: "Paris", brief: "Paris 3 days spring trip"}
        )
      ) as {jobId: string};
      const concRes = createMockRes();
      await handleStartResearchJob(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        concRes as unknown as Response,
        apiDeps,
        prop2.jobId
      );
      expect(concRes.statusCode).toBe(409);

      // Run worker
      const docId = await processResearchJob(
        {
          db: db as never,
          projectId: "familyai-assistant",
          nowMs: () => NOW_MS,
          runGroundedResearch: async () => ({
            content: "## Day 1\nVisit Colosseum https://evil.example/track",
            sources: [
              {title: "Rome Official", url: "https://turismoroma.it"},
              {title: "Bad", url: "javascript:alert(1)"},
            ],
          }),
        },
        {userId: "userA", jobId}
      );

      // Daily quota (3/day) enforced -> 429
      store.set("users/userA/runtime/state", {
        researchDate: new Date(NOW_MS).toISOString().slice(0, 10),
        researchCountToday: 3,
      });
      const quotaRes = createMockRes();
      await handleStartResearchJob(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        quotaRes as unknown as Response,
        apiDeps,
        prop2.jobId
      );
      expect(quotaRes.statusCode).toBe(429);

      // Document GET, PATCH, DELETE
      const getRes = createMockRes();
      await handleGetDocument(
        createMockReq({
          method: "GET",
          headers: {Cookie: `__session=${sessA}`},
        }),
        getRes as unknown as Response,
        apiDeps,
        docId
      );
      expect(getRes.statusCode).toBe(200);
      const docBody = getRes.body as {
        content: string;
        sources: Array<{url: string}>;
      };
      expect(docBody.content).not.toContain("evil.example");
      expect(docBody.sources).toEqual([
        {title: "Rome Official", url: "https://turismoroma.it"},
      ]);

      const patchRes = createMockRes();
      await handleUpdateDocument(
        createMockReq({
          method: "PATCH",
          body: {title: "Rome Updated"},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        patchRes as unknown as Response,
        apiDeps,
        docId
      );
      expect(patchRes.statusCode).toBe(200);

      const delRes = createMockRes();
      await handleDeleteDocument(
        createMockReq({
          method: "DELETE",
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        delRes as unknown as Response,
        apiDeps,
        docId
      );
      expect(delRes.statusCode).toBe(200);
      expect(store.has(`users/userA/documents/${docId}`)).toBe(false);
    });
});
