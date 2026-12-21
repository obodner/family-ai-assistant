import {Timestamp} from "firebase-admin/firestore";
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
  computeNextRunAt,
  DEFAULT_DAILY_TASKS_ROUTINE_ID,
  handleDeleteRoutine,
  handleListRoutines,
  handleUpdateRoutine,
  processRoutineRun,
  runRoutineSchedulerTick,
} from "../handlers/routines.js";
import {executeWorkspaceTool} from "../tools/workspaceTools.js";

const PORTAL_ORIGIN = "https://assistant.mytiktak.com";
const NOW_MS = Date.UTC(2026, 11, 7, 5, 0, 0); // 07:00 Asia/Jerusalem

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
 * Creates an in-memory Firestore mock supporting collectionGroup("routines").
 * @return {object} Mock Firestore and store map.
 */
function createInMemoryDb() {
  const store = new Map<string, Record<string, unknown>>();

  const makeDocRef = (path: string) => ({
    path,
    id: path.split("/").pop() || "",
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

  const makeQuery = (
    matchFn: (path: string) => string | null,
    filters: Array<{field: string; op: string; value: unknown}> = []
  ) => {
    const queryObj = {
      where(field: string, op: string, value: unknown) {
        return makeQuery(matchFn, [...filters, {field, op, value}]);
      },
      async get() {
        const docs: Array<{
          id: string;
          ref: ReturnType<typeof makeDocRef>;
          data: () => Record<string, unknown>;
        }> = [];
        for (const [k, v] of store.entries()) {
          const docId = matchFn(k);
          if (!docId) continue;
          const matches = filters.every((f) => {
            const val = v[f.field];
            if (f.op === "==") return val === f.value;
            const a = val instanceof Timestamp ? val.toMillis() : Number(val);
            const b =
              f.value instanceof Timestamp ?
                f.value.toMillis() :
                Number(f.value);
            if (f.op === "<=") return a <= b;
            return false;
          });
          if (matches) {
            docs.push({id: docId, ref: makeDocRef(k), data: () => v});
          }
        }
        return {size: docs.length, empty: docs.length === 0, docs};
      },
    };
    return queryObj;
  };

  const makeCollection = (prefix: string) => ({
    doc(id: string) {
      return makeDocRef(`${prefix}/${id}`);
    },
    ...makeQuery((k) => {
      if (!k.startsWith(`${prefix}/`)) return null;
      const rest = k.slice(prefix.length + 1);
      return rest.includes("/") ? null : rest;
    }),
  });

  const db = {
    collection(name: string) {
      return makeCollection(name);
    },
    collectionGroup(name: string) {
      return makeQuery((k) => {
        const parts = k.split("/");
        return parts.length >= 2 && parts[parts.length - 2] === name ?
          parts[parts.length - 1] :
          null;
      });
    },
    async runTransaction<T>(
      fn: (tx: {
        get: (ref: ReturnType<typeof makeDocRef>) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => void;
      }) => Promise<T>
    ) {
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => {
          store.set(ref.path, {...data});
        },
      };
      return fn(tx);
    },
  };

  return {db, store};
}

describe("Phase 6: Agile Scheduled Routines", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks create_routine after external data & enforces max 5/user",
    async () => {
      const {db} = createInMemoryDb();
      const blocked = await executeWorkspaceTool(
        {
          db: db as never,
          clientId: "cid",
          clientSecret: "csec",
          blockRoutineCreation: true,
        },
        "userA",
        "create_routine",
        {
          title: "Daily Quiz",
          prompt: "Give me a 3-question trivia quiz",
          days: [0, 1, 2, 3, 4, 5, 6],
          time: "08:00",
        }
      );
      expect(JSON.parse(blocked)).toEqual({
        error: "BLOCKED_AFTER_EXTERNAL_DATA",
      });

      for (let i = 0; i < 5; i++) {
        const res = JSON.parse(
          await executeWorkspaceTool(
            {db: db as never, clientId: "cid", clientSecret: "csec"},
            "userA",
            "create_routine",
            {
              title: `Routine ${i}`,
              prompt: "Give me a movie review",
              days: [5],
              time: "18:00",
            }
          )
        ) as {status: string};
        expect(res.status).toBe("created");
      }

      const sixth = JSON.parse(
        await executeWorkspaceTool(
          {db: db as never, clientId: "cid", clientSecret: "csec"},
          "userA",
          "create_routine",
          {
            title: "Routine 6",
            prompt: "Another routine",
            days: [0],
            time: "09:00",
          }
        )
      ) as {error: string};
      expect(sixth.error).toBe("MAX_ROUTINES_REACHED");
    });

  it("computes DST-safe nextRunAt, deduplicates ticks, skips late, " +
    "& auto-pauses after 3 failures",
  async () => {
    const {db, store} = createInMemoryDb();
    const sessA = "a".repeat(40);
    store.set(`web_sessions/${sha256Hex(sessA)}`, {
      userId: "userA",
      expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
      lastAuthAt: Timestamp.fromMillis(NOW_MS),
      createdAt: Timestamp.fromMillis(NOW_MS),
    });
    store.set("users/userA", {displayName: "Oren"});
    store.set("users/userA/push_subscriptions/dev1", {
      sessionIdHash: "h1",
      endpoint: "https://push.example/1",
      keys: {p256dh: "p", auth: "a"},
    });

    // Compute nextRunAt in Asia/Jerusalem
    const nextMs = computeNextRunAt([1], "07:30", "Asia/Jerusalem", NOW_MS);
    expect(nextMs).toBeGreaterThan(NOW_MS);

    const created = JSON.parse(
      await executeWorkspaceTool(
        {db: db as never, clientId: "cid", clientSecret: "csec"},
        "userA",
        "create_routine",
        {
          title: "Daily Quiz",
          prompt: "Generate a daily quiz",
          days: [0, 1, 2, 3, 4, 5, 6],
          time: "07:30",
          allowedSources: ["web_search"],
        }
      )
    ) as {routineId: string};

    // Force due now
    const rKey = `users/userA/routines/${created.routineId}`;
    store.set(rKey, {
      ...store.get(rKey),
      nextRunAt: Timestamp.fromMillis(NOW_MS - 1000),
    });

    const enqueued: Array<{
      userId: string;
      routineId: string;
      scheduledForMs: number;
      runKey: string;
    }> = [];
    const tickCount = await runRoutineSchedulerTick({
      db: db as never,
      nowMs: () => NOW_MS,
      enqueueRoutineRun: async (p) => {
        enqueued.push(p);
      },
    });
    expect(tickCount).toBe(1);

    const pushes: string[] = [];
    const workerDeps = {
      db: db as never,
      projectId: "familyai-assistant",
      clientId: "cid",
      clientSecret: "csec",
      nowMs: () => NOW_MS,
      generateTurn: async () => ({text: "שאלה 1: מה בירת ישראל?"}),
      sendWebPush: async (_s: unknown, p: string) => {
        pushes.push(p);
      },
    };

    const status1 = await processRoutineRun(workerDeps, enqueued[0]);
    expect(status1).toBe("executed");
    expect(pushes).toHaveLength(1);

    // Duplicate runKey -> "duplicate"
    const statusDup = await processRoutineRun(workerDeps, enqueued[0]);
    expect(statusDup).toBe("duplicate");

    // >2 hours late -> "skipped"
    const lateStatus = await processRoutineRun(workerDeps, {
      userId: "userA",
      routineId: created.routineId,
      scheduledForMs: NOW_MS - 3 * 3600 * 1000,
      runKey: "late_run_1",
      manual: false,
    });
    expect(lateStatus).toBe("skipped");

    // 3 consecutive failures -> auto-pause (enabled = false)
    const failDeps = {
      ...workerDeps,
      generateTurn: async () => {
        throw new Error("LLM down");
      },
    };
    for (let i = 1; i <= 3; i++) {
      await expect(
        processRoutineRun(failDeps, {
          userId: "userA",
          routineId: created.routineId,
          scheduledForMs: NOW_MS,
          runKey: `fail_${i}`,
          manual: true,
        })
      ).rejects.toThrow("LLM down");
    }
    expect(store.get(rKey)?.enabled).toBe(false);

    // PATCH & DELETE via API
    const patchRes = createMockRes();
    await handleUpdateRoutine(
      createMockReq({
        method: "PATCH",
        body: {enabled: true, time: "09:00"},
        headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
      }),
      patchRes as unknown as Response,
      {db: db as never, allowedOrigins: [PORTAL_ORIGIN], nowMs: () => NOW_MS},
      created.routineId
    );
    expect(patchRes.statusCode).toBe(200);
    expect(store.get(rKey)?.enabled).toBe(true);

    const delRes = createMockRes();
    await handleDeleteRoutine(
      createMockReq({
        method: "DELETE",
        headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
      }),
      delRes as unknown as Response,
      {db: db as never, allowedOrigins: [PORTAL_ORIGIN]},
      created.routineId
    );
    expect(delRes.statusCode).toBe(200);
    expect(store.has(rKey)).toBe(false);
  });

  it("seeds daily tasks routine and returns taskId", async () => {
    const {db, store} = createInMemoryDb();
    const sessA = "b".repeat(40);
    store.set("users/userA", {
      displayName: "Oren",
      phoneE164: "+972500000001",
      role: "admin",
      familyId: "fam1",
    });
    store.set("users/userA/config/preferences", {
      tasksEnabled: true,
      tasksLevel: "act",
    });
    store.set("users/userA/secrets/google_oauth", {
      encryptedRefreshToken: "enc-rt",
      scopes: ["https://www.googleapis.com/auth/tasks"],
      needsReconnect: false,
    });
    store.set(`web_sessions/${sha256Hex(sessA)}`, {
      userId: "userA",
      expiresAt: Timestamp.fromMillis(NOW_MS + 3600 * 1000),
      lastAuthAt: Timestamp.fromMillis(NOW_MS),
      createdAt: Timestamp.fromMillis(NOW_MS),
    });

    // 1. list_tasks includes Google Task id
    const listOut = await executeWorkspaceTool(
      {
        db: db as never,
        clientId: "cid",
        clientSecret: "csec",
        kmsClient: {
          encrypt: async () => [{ciphertext: Buffer.from("enc")}, null, null],
          decrypt: async () => [{plaintext: Buffer.from("rt")}, null, null],
        },
        getAccessToken: async () => "at",
        fetchFn: (async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            items: [
              {
                id: "MTIzNDU2Nzg5MA==",
                title: "לשלם חשבון חשמל",
                status: "needsAction",
                due: "2026-12-10T00:00:00.000Z",
              },
            ],
          }),
        })) as unknown as typeof fetch,
      },
      "userA",
      "list_tasks",
      {showCompleted: false}
    );
    expect(listOut).toContain("MTIzNDU2Nzg5MA==");
    expect(listOut).toContain("לשלם חשבון חשמל");

    // 2. First GET /routines seeds default daily-tasks-wrapup routine
    const listRes1 = createMockRes();
    await handleListRoutines(
      createMockReq({
        method: "GET",
        headers: {Cookie: `__session=${sessA}`},
      }),
      listRes1 as unknown as Response,
      {db: db as never, allowedOrigins: [PORTAL_ORIGIN], nowMs: () => NOW_MS}
    );
    expect(listRes1.statusCode).toBe(200);
    const body1 = listRes1.body as {routines: Array<{routineId: string}>};
    expect(body1.routines).toHaveLength(1);
    expect(body1.routines[0].routineId).toBe(DEFAULT_DAILY_TASKS_ROUTINE_ID);

    // 3. Routine binds complete_task and posts message on NO_TASKS_TODAY
    const boundToolNames: string[] = [];
    const pushes: string[] = [];
    const silentStatus = await processRoutineRun(
      {
        db: db as never,
        projectId: "familyai-assistant",
        clientId: "cid",
        clientSecret: "csec",
        nowMs: () => NOW_MS,
        generateTurn: async (inp) => {
          boundToolNames.push(...inp.tools.map((t) => t.name || ""));
          return {text: "NO_TASKS_TODAY"};
        },
        sendWebPush: async (_s, p) => {
          pushes.push(p);
        },
      },
      {
        userId: "userA",
        routineId: DEFAULT_DAILY_TASKS_ROUTINE_ID,
        scheduledForMs: NOW_MS,
        runKey: "daily_silent_1",
        manual: false,
      }
    );
    expect(silentStatus).toBe("executed");
    expect(boundToolNames).toContain("list_tasks");
    expect(boundToolNames).toContain("complete_task");
    const sessAfterScheduled = store.get("users/userA/sessions/active") as {
      messages: Array<{content: string}>;
    };
    expect(sessAfterScheduled.messages[0].content).toContain(
      "אין משימות פתוחות להיום."
    );

    // 4. Manual run with NO_TASKS_TODAY also posts friendly Hebrew feedback
    const manualStatus = await processRoutineRun(
      {
        db: db as never,
        projectId: "familyai-assistant",
        clientId: "cid",
        clientSecret: "csec",
        nowMs: () => NOW_MS,
        generateTurn: async () => ({text: "NO_TASKS_TODAY"}),
      },
      {
        userId: "userA",
        routineId: DEFAULT_DAILY_TASKS_ROUTINE_ID,
        scheduledForMs: NOW_MS,
        runKey: "daily_manual_1",
        manual: true,
      }
    );
    expect(manualStatus).toBe("executed");
    const sessAfterManual = store.get("users/userA/sessions/active") as {
      messages: Array<{content: string}>;
    };
    expect(sessAfterManual.messages[1].content).toContain(
      "אין משימות פתוחות להיום."
    );

    // 5. Deleting default routine keeps it deleted on subsequent GET /routines
    const delRes = createMockRes();
    await handleDeleteRoutine(
      createMockReq({
        method: "DELETE",
        headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
      }),
      delRes as unknown as Response,
      {db: db as never, allowedOrigins: [PORTAL_ORIGIN]},
      DEFAULT_DAILY_TASKS_ROUTINE_ID
    );
    expect(delRes.statusCode).toBe(200);

    const listRes2 = createMockRes();
    await handleListRoutines(
      createMockReq({
        method: "GET",
        headers: {Cookie: `__session=${sessA}`},
      }),
      listRes2 as unknown as Response,
      {db: db as never, allowedOrigins: [PORTAL_ORIGIN], nowMs: () => NOW_MS}
    );
    const body2 = listRes2.body as {routines: Array<{routineId: string}>};
    expect(body2.routines).toHaveLength(0);
  });
});
