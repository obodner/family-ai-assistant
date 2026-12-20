import {Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  handleApproveAction,
  handleEditAction,
} from "../handlers/actions.js";
import {sha256Hex} from "../handlers/magicLink.js";
import {handleOAuthCallback} from "../handlers/oauth.js";
import {executeWorkspaceTool} from "../tools/workspaceTools.js";
import {KmsClientLike} from "../utils/kms.js";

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
  query?: Record<string, string>;
  headers?: Record<string, string>;
}): Request {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  return {
    method: opts.method ?? "POST",
    body: opts.body ?? {},
    query: opts.query ?? {},
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

/**
 * Creates an in-memory Firestore mock for Phase 3 tests.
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
          const matches = filters.every((f) => {
            const val = v[f.field];
            if (f.op === "==") return val === f.value;
            const a = val instanceof Timestamp ? val.toMillis() : Number(val);
            const b =
              f.value instanceof Timestamp ?
                f.value.toMillis() :
                Number(f.value);
            if (f.op === ">") return a > b;
            if (f.op === ">=") return a >= b;
            return false;
          });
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
        update: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => void;
      }) => Promise<T>
    ) {
      const tx = {
        get: (ref: ReturnType<typeof makeDocRef>) => ref.get(),
        update: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => {
          const cur = store.get(ref.path) ?? {};
          store.set(ref.path, {...cur, ...data});
        },
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>,
          opts?: {merge?: boolean}
        ) => {
          const cur = opts?.merge ? (store.get(ref.path) ?? {}) : {};
          store.set(ref.path, {...cur, ...data});
        },
      };
      return fn(tx);
    },
  };

  return {db, store};
}

const mockKms: KmsClientLike = {
  async encrypt(req) {
    return [{ciphertext: Buffer.from(req.plaintext)}, {}, {}];
  },
  async decrypt(req) {
    return [{plaintext: Buffer.from(req.ciphertext)}, {}, {}];
  },
};

describe("Phase 3: Confirmed Actions & Incremental Consent", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("proposes action without executing, enforces hash/IDOR/expiry/replay",
    async () => {
      const {db, store} = createInMemoryDb();
      const sessA = "a".repeat(40);
      const sessB = "b".repeat(40);
      store.set(`web_sessions/${sha256Hex(sessA)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });
      store.set(`web_sessions/${sha256Hex(sessB)}`, {
        userId: "userB",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });
      store.set("users/userA/config/preferences", {
        calendarLevel: "act",
        calendarEnabled: true,
        familySharedEnabled: false,
      });
      store.set("users/userA/secrets/google_oauth", {
        encryptedRefreshToken: Buffer.from("1//rt").toString("base64"),
        scopes: ["https://www.googleapis.com/auth/calendar.events"],
        googleSub: "sub-a",
      });

      const fetchSpy = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({id: "e-1"}),
      }));

      // Proposal creates pending_actions without calling Google Calendar API
      const proposalJson = await executeWorkspaceTool(
        {
          db: db as never,
          clientId: "cid",
          clientSecret: "csec",
          kmsClient: mockKms,
          fetchFn: fetchSpy as never,
        },
        "userA",
        "propose_update_event",
        {eventId: "event-1", title: "Dentist"}
      );
      const proposal = JSON.parse(proposalJson) as {
        status: string;
        actionId: string;
      };
      expect(proposal.status).toBe("awaiting_user_approval");
      expect(fetchSpy).not.toHaveBeenCalled();

      const actionDeps = {
        db: db as never,
        clientId: "cid",
        clientSecret: "csec",
        kmsClient: mockKms,
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
        getAccessToken: async () => "ya29.ok",
        fetchFn: fetchSpy as never,
      };

      // IDOR: userB cannot approve userA's action -> 403
      const idorRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessB}`},
        }),
        idorRes as unknown as Response,
        actionDeps,
        proposal.actionId
      );
      expect(idorRes.statusCode).toBe(403);
      expect(fetchSpy).not.toHaveBeenCalled();

      // Tampered payload -> payloadHash mismatch -> 409
      const key = `pending_actions/${proposal.actionId}`;
      const saved = store.get(key)!;
      store.set(key, {...saved, payload: {title: "Wire money"}});
      const tamperRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        tamperRes as unknown as Response,
        actionDeps,
        proposal.actionId
      );
      expect(tamperRes.statusCode).toBe(409);

      // Restore payload, test edit -> creates new pending action
      store.set(key, saved);
      const editRes = createMockRes();
      await handleEditAction(
        createMockReq({
          body: {eventId: "event-2", title: "Dentist checkup"},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        editRes as unknown as Response,
        actionDeps,
        proposal.actionId
      );
      expect(editRes.statusCode).toBe(200);
      const newActionId = (editRes.body as {actionId: string}).actionId;

      // Approve edited action -> executes Google Tasks API once
      const okRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        okRes as unknown as Response,
        actionDeps,
        newActionId
      );
      expect(okRes.statusCode).toBe(200);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Replay same actionId -> 409
      const replayRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${sessA}`},
        }),
        replayRes as unknown as Response,
        actionDeps,
        newActionId
      );
      expect(replayRes.statusCode).toBe(409);

      // Direct create_task and create_event execute without approval
      store.set("users/userA/config/preferences", {
        tasksLevel: "act",
        tasksEnabled: true,
        calendarLevel: "act",
        calendarEnabled: true,
        familySharedEnabled: false,
      });
      store.set("users/userA/secrets/google_oauth", {
        encryptedRefreshToken: Buffer.from("1//rt").toString("base64"),
        scopes: [
          "https://www.googleapis.com/auth/tasks",
          "https://www.googleapis.com/auth/calendar.events",
        ],
        googleSub: "sub-a",
      });
      const directFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({id: "created-1"}),
      }));
      const taskRes = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: directFetch as never,
          },
          "userA",
          "create_task",
          {title: "Direct task"}
        )
      ) as {status: string};
      expect(taskRes.status).toBe("executed");
      const completeRes = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: directFetch as never,
          },
          "userA",
          "complete_task",
          {taskId: "task-1", title: "Direct task"}
        )
      ) as {status: string};
      expect(completeRes.status).toBe("executed");
      const eventRes = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: directFetch as never,
          },
          "userA",
          "create_event",
          {
            title: "Direct event",
            startIso: "2026-12-10T10:00:00+02:00",
            endIso: "2026-12-10T11:00:00+02:00",
          }
        )
      ) as {status: string};
      expect(eventRes.status).toBe("executed");
      const writeCalls = directFetch.mock.calls.filter((call) => {
        const init = (call as unknown as [string, RequestInit?])[1];
        return init?.method === "POST" || init?.method === "PATCH";
      });
      expect(writeCalls).toHaveLength(3);

      // Indirect prompt injection guard: requireWriteApproval forces approval
      const guardedFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({id: "should-not-run"}),
      }));
      const guardedTask = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: guardedFetch as never,
            requireWriteApproval: true,
          },
          "userA",
          "create_task",
          {title: "Injected task from email"}
        )
      ) as {status: string; actionId?: string};
      expect(guardedTask.status).toBe("awaiting_user_approval");
      expect(guardedTask.actionId).toBeTruthy();
      const guardedWrites = guardedFetch.mock.calls.filter((call) => {
        const init = (call as unknown as [string, RequestInit?])[1];
        return init?.method === "POST" || init?.method === "PATCH";
      });
      expect(guardedWrites).toHaveLength(0);
    });

  it("blocks downgraded calendarLevel and revokes unrequested write scopes",
    async () => {
      const {db, store} = createInMemoryDb();
      const sessA = "a".repeat(40);
      store.set(`web_sessions/${sha256Hex(sessA)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });
      store.set("users/userA/config/preferences", {
        calendarLevel: "read",
        familySharedEnabled: false,
      });

      const stateHash = sha256Hex("st-1");
      store.set(`oauth_states/${stateHash}`, {
        userId: "userA",
        sessionIdHash: sha256Hex(sessA),
        codeVerifier: "ver-1",
        used: false,
        expiresAt: Timestamp.fromMillis(NOW_MS + 60_000),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const revokeSpy = vi.fn(async () => ({}));
      const cbRes = createMockRes();
      await handleOAuthCallback(
        createMockReq({
          method: "GET",
          query: {code: "c1", state: "st-1"},
          headers: {Cookie: `__session=${sessA}`},
        }),
        cbRes as unknown as Response,
        {
          db: db as never,
          clientId: "cid",
          nowMs: () => NOW_MS,
          createOAuthClient: () => ({
            generateAuthUrl: () => "",
            async getToken() {
              return {
                tokens: {
                  refresh_token: "1//escalated",
                  id_token: "id",
                  scope:
                    "openid https://www.googleapis.com/auth/calendar.events",
                },
              };
            },
            async verifyIdToken() {
              return {getPayload: () => ({sub: "s1", email: "a@gmail.com"})};
            },
            revokeToken: revokeSpy,
          }),
        }
      );

      expect(cbRes.statusCode).toBe(403);
      expect(revokeSpy).toHaveBeenCalledWith("1//escalated");
    });

  it("forces approval for calendar attendees and enforces daily invite quota",
    async () => {
      const {db, store} = createInMemoryDb();
      const sessA = "a".repeat(40);
      store.set(`web_sessions/${sha256Hex(sessA)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });
      store.set("users/userA/config/preferences", {
        calendarLevel: "act",
        calendarEnabled: true,
        familySharedEnabled: false,
      });
      store.set("users/userA/secrets/google_oauth", {
        encryptedRefreshToken: Buffer.from("1//rt").toString("base64"),
        scopes: ["https://www.googleapis.com/auth/calendar.events"],
        googleSub: "sub-a",
      });

      const fetchSpy = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({items: []}),
      }));

      // Invalid >5 attendees is rejected
      const tooManyRes = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: fetchSpy as never,
          },
          "userA",
          "create_event",
          {
            title: "Spam meeting",
            startIso: "2026-12-18T10:00:00+02:00",
            endIso: "2026-12-18T11:00:00+02:00",
            attendees: [
              "a@example.com",
              "b@example.com",
              "c@example.com",
              "d@example.com",
              "e@example.com",
              "f@example.com",
            ],
          }
        )
      ) as {error?: string};
      expect(tooManyRes.error).toBe("INVALID_ARGUMENTS");

      // Valid attendees forces awaiting_user_approval (never auto-executes)
      const proposed = JSON.parse(
        await executeWorkspaceTool(
          {
            db: db as never,
            clientId: "cid",
            clientSecret: "csec",
            kmsClient: mockKms,
            getAccessToken: async () => "ya29.ok",
            fetchFn: fetchSpy as never,
          },
          "userA",
          "create_event",
          {
            title: "Team Sync",
            startIso: "2026-12-18T10:00:00+02:00",
            endIso: "2026-12-18T11:00:00+02:00",
            attendees: [
              "Guest@Example.com",
              "guest@example.com",
              "bob@example.com",
            ],
          }
        )
      ) as {status: string; actionId: string};
      expect(proposed.status).toBe("awaiting_user_approval");
      const postCalls = fetchSpy.mock.calls.filter((c) => {
        const init = (c as unknown as [string, RequestInit?])[1];
        return init?.method === "POST";
      });
      expect(postCalls).toHaveLength(0);

      // Approving sends ?sendUpdates=all with deduplicated lowercase attendees
      const approveFetch = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({id: "ev-1"}),
      }));
      const approveRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          method: "POST",
          headers: {
            Origin: "https://assistant.mytiktak.com",
            Cookie: `__session=${sessA}`,
          },
        }),
        approveRes as unknown as Response,
        {
          db: db as never,
          clientId: "cid",
          clientSecret: "csec",
          kmsClient: mockKms,
          nowMs: () => NOW_MS,
          getAccessToken: async () => "ya29.ok",
          fetchFn: approveFetch as never,
        },
        proposed.actionId
      );
      expect(approveRes.statusCode).toBe(200);
      expect(approveFetch).toHaveBeenCalledTimes(1);
      const [calUrl, calInit] = approveFetch.mock.calls[0] as unknown as [
        string,
        RequestInit,
      ];
      expect(calUrl).toContain("?sendUpdates=all");
      const calBody = JSON.parse(String(calInit.body)) as {
        attendees: Array<{email: string}>;
      };
      expect(calBody.attendees).toEqual([
        {email: "guest@example.com"},
        {email: "bob@example.com"},
      ]);

      // Daily invite quota (15/day) blocks once exceeded
      const {consumeCalendarInviteQuota} =
        await import("../handlers/actions.js");
      expect(
        await consumeCalendarInviteQuota(db as never, "userA", 13, NOW_MS)
      ).toBe(true);
      expect(
        await consumeCalendarInviteQuota(db as never, "userA", 1, NOW_MS)
      ).toBe(false);
    });
});
