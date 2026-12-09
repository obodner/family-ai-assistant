import {Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import * as logger from "firebase-functions/logger";
import {Response} from "express";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {handleApproveAction} from "../handlers/actions.js";
import {processAssistantTurn} from "../handlers/chat.js";
import {sha256Hex} from "../handlers/magicLink.js";
import {
  containsSensitiveSecret,
  handleCreateMemories,
  handleDeleteAllMemories,
  handleListMemories,
  handleUpdateMemory,
  MAX_USER_MEMORIES,
  purgeAllUserMemories,
} from "../handlers/memories.js";
import {processRoutineRun} from "../handlers/routines.js";
import {executeWorkspaceTool} from "../tools/workspaceTools.js";

const PORTAL_ORIGIN = "https://assistant.mytiktak.com";
const NOW_MS = Date.UTC(2026, 11, 8, 10, 0, 0);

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
  const headers = opts.headers ?? {};
  return {
    method: opts.method ?? "POST",
    body: opts.body ?? {},
    get(name: string) {
      const k = Object.keys(headers).find(
        (h) => h.toLowerCase() === name.toLowerCase()
      );
      return k ? headers[k] : undefined;
    },
  } as unknown as Request;
}

/**
 * Creates an in-memory Firestore mock supporting nested collections & orderBy.
 * @return {object} Mock db and backing store.
 */
function createInMemoryDb() {
  const store = new Map<string, Record<string, unknown>>();
  let autoId = 1;

  const makeSnap = (path: string) => {
    const data = store.get(path);
    const id = path.split("/").pop() || "";
    return {
      id,
      exists: data !== undefined,
      data: () => data,
      ref: makeDocRef(path),
    };
  };

  const makeQuery = (prefix: string) => {
    const ops: Array<{field: string; op: string; val: unknown}> = [];
    const q = {
      where(field: string, op: string, val: unknown) {
        ops.push({field, op, val});
        return q;
      },
      orderBy() {
        return q;
      },
      limit() {
        return q;
      },
      async get() {
        const docs: Array<ReturnType<typeof makeSnap>> = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`)) continue;
          const rest = k.slice(prefix.length + 1);
          if (rest.includes("/")) continue;
          let match = true;
          for (const cond of ops) {
            const fv = v[cond.field];
            if (cond.op === "==" && fv !== cond.val) match = false;
            if (cond.op === ">") {
              const fn = fv instanceof Timestamp ? fv.toMillis() : Number(fv);
              const vn =
                cond.val instanceof Timestamp ?
                  cond.val.toMillis() :
                  Number(cond.val);
              if (!(fn > vn)) match = false;
            }
          }
          if (match) docs.push(makeSnap(k));
        }
        return {docs, empty: docs.length === 0, size: docs.length};
      },
    };
    return q;
  };

  const makeColRef = (prefix: string) => ({
    ...makeQuery(prefix),
    doc(id?: string) {
      return makeDocRef(`${prefix}/${id ?? `auto-${autoId++}`}`);
    },
  });

  const makeDocRef = (path: string) => ({
    id: path.split("/").pop() || "",
    path,
    async get() {
      return makeSnap(path);
    },
    async set(data: Record<string, unknown>, opts?: {merge?: boolean}) {
      if (opts?.merge && store.has(path)) {
        store.set(path, {...store.get(path), ...data});
      } else {
        store.set(path, {...data});
      }
    },
    async update(data: Record<string, unknown>) {
      const existing = store.get(path) ?? {};
      store.set(path, {...existing, ...data});
    },
    async delete() {
      store.delete(path);
    },
    collection(name: string) {
      return makeColRef(`${path}/${name}`);
    },
  });

  const db = {
    collection(name: string) {
      return makeColRef(name);
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: (ref: {get: () => Promise<unknown>}) => ref.get(),
        set: (
          ref: {
            set: (
              d: Record<string, unknown>,
              o?: {merge?: boolean}
            ) => Promise<void>;
          },
          data: Record<string, unknown>,
          opts?: {merge?: boolean}
        ) => ref.set(data, opts),
        update: (
          ref: {update: (d: Record<string, unknown>) => Promise<void>},
          data: Record<string, unknown>
        ) => ref.update(data),
      };
      return fn(tx);
    },
  };

  return {db, store};
}

describe("Sprint 8: Explicit Memory (תזכור ש...)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("blocks propose_memory after external untrusted data in same turn",
    async () => {
      const {db} = createInMemoryDb();
      const out = await executeWorkspaceTool(
        {
          db: db as never,
          clientId: "cid",
          clientSecret: "csec",
          blockRoutineCreation: true,
        },
        "userM",
        "propose_memory",
        {text: "אני צמחוני"}
      );
      expect(out).toContain("BLOCKED_AFTER_EXTERNAL_DATA");
    });

  it("rejects secrets, >300 chars, and >50 memories across chat & settings",
    async () => {
      expect(containsSensitiveSecret("4580-1234-5678-9012")).toBe(true);
      expect(containsSensitiveSecret("password: mySecret123")).toBe(true);
      expect(containsSensitiveSecret("Bearer ya29.a0AfH6SMBx12345")).toBe(
        true
      );
      expect(containsSensitiveSecret("אני צמחוני ומעדיף טיסות ישירות")).toBe(
        false
      );

      const {db, store} = createInMemoryDb();
      const rawSession = "m".repeat(40);
      store.set(`web_sessions/${sha256Hex(rawSession)}`, {
        userId: "userM",
        expiresAt: Timestamp.fromMillis(NOW_MS + 30 * 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const deps = {
        db: db as never,
        portalOrigin: PORTAL_ORIGIN,
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
      };

      // Secret rejected via Settings API (400)
      const secRes = createMockRes();
      await handleCreateMemories(
        createMockReq({
          body: {text: "סיסמה: abc12345"},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        secRes as unknown as Response,
        deps
      );
      expect(secRes.statusCode).toBe(400);

      // >300 chars rejected via Settings API (400)
      const longRes = createMockRes();
      await handleCreateMemories(
        createMockReq({
          body: {text: "א".repeat(301)},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        longRes as unknown as Response,
        deps
      );
      expect(longRes.statusCode).toBe(400);

      // Pre-fill 50 memories
      for (let i = 0; i < MAX_USER_MEMORIES; i++) {
        store.set(`users/userM/memories/mem-${i}`, {
          text: `עובדה ${i}`,
          source: "user_explicit",
          createdAt: Timestamp.fromMillis(NOW_MS + i),
          updatedAt: Timestamp.fromMillis(NOW_MS + i),
        });
      }

      // 51st rejected via Settings API
      const maxRes = createMockRes();
      await handleCreateMemories(
        createMockReq({
          body: {text: "עובדה 51"},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        maxRes as unknown as Response,
        deps
      );
      expect(maxRes.statusCode).toBe(400);

      // 51st rejected via chat tool propose_memory
      const toolMax = await executeWorkspaceTool(
        {db: db as never, clientId: "cid", clientSecret: "csec"},
        "userM",
        "propose_memory",
        {text: "עובדה 51"}
      );
      expect(toolMax).toContain("MAX_MEMORIES_REACHED");
    });

  it("injects <user_memory> below rules in chat & routines when enabled",
    async () => {
      const {db, store} = createInMemoryDb();
      store.set("users/userP", {displayName: "Oren"});
      store.set("users/userP/secrets/google_oauth", {
        encryptedRefreshToken: "enc",
        scopes: [],
        needsReconnect: false,
      });
      store.set("users/userP/memories/m1", {
        text: "אני צמחוני",
        source: "user_explicit",
        createdAt: Timestamp.fromMillis(NOW_MS),
        updatedAt: Timestamp.fromMillis(NOW_MS),
      });
      store.set("users/userP/routines/r1", {
        userId: "userP",
        title: "בוקר",
        prompt: "הצע ארוחה",
        days: [0, 1, 2, 3, 4, 5, 6],
        time: "08:00",
        tz: "Asia/Jerusalem",
        enabled: true,
        allowedSources: [],
        allowTaskProposals: false,
        nextRunAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      // Enabled by default
      let chatSys = "";
      await processAssistantTurn(
        {
          db: db as never,
          projectId: "familyai-assistant",
          clientId: "cid",
          clientSecret: "csec",
          nowMs: () => NOW_MS,
          generateTurn: async (inp) => {
            chatSys = inp.systemInstruction;
            return {text: "בתיאבון!"};
          },
        },
        {
          userId: "userP",
          messageId: "msg-mem-chat-1",
          text: "מה לאכול?",
          timestampMs: NOW_MS,
        }
      );
      expect(chatSys).toContain("<user_memory>");
      expect(chatSys).toContain("אני צמחוני");
      expect(chatSys.indexOf("<security>")).toBeLessThan(
        chatSys.indexOf("<user_memory>")
      );

      let routineSys = "";
      await processRoutineRun(
        {
          db: db as never,
          projectId: "familyai-assistant",
          clientId: "cid",
          clientSecret: "csec",
          nowMs: () => NOW_MS,
          generateTurn: async (inp) => {
            routineSys = inp.systemInstruction;
            return {text: "שקשוקה"};
          },
        },
        {
          userId: "userP",
          routineId: "r1",
          runKey: "r1_1",
          scheduledForMs: NOW_MS,
        }
      );
      expect(routineSys).toContain("<user_memory>");
      expect(routineSys).toContain("אני צמחוני");

      // Disabled via memoryEnabled: false
      store.set("users/userP/config/preferences", {
        gmailEnabled: false,
        calendarEnabled: false,
        tasksEnabled: false,
        memoryEnabled: false,
        familySharedEnabled: false,
      });
      let disabledSys = "";
      await processAssistantTurn(
        {
          db: db as never,
          projectId: "familyai-assistant",
          clientId: "cid",
          clientSecret: "csec",
          nowMs: () => NOW_MS,
          generateTurn: async (inp) => {
            disabledSys = inp.systemInstruction;
            return {text: "אוקיי"};
          },
        },
        {
          userId: "userP",
          messageId: "msg-mem-chat-2",
          text: "מה לאכול?",
          timestampMs: NOW_MS + 1000,
        }
      );
      expect(disabledSys).not.toContain("</user_memory>");
      expect(disabledSys).not.toContain("אני צמחוני");
    });

  it("supports confirm card, Settings CRUD, forget all & zero-PII logs",
    async () => {
      const {db, store} = createInMemoryDb();
      const rawSession = "c".repeat(40);
      store.set(`web_sessions/${sha256Hex(rawSession)}`, {
        userId: "userC",
        expiresAt: Timestamp.fromMillis(NOW_MS + 30 * 86400_000),
        lastAuthAt: Timestamp.fromMillis(NOW_MS),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const secretPhrase = "מעדיף טיסות ישירות בלבד";
      const propOut = await executeWorkspaceTool(
        {db: db as never, clientId: "cid", clientSecret: "csec"},
        "userC",
        "propose_memory",
        {text: secretPhrase}
      );
      const {actionId} = JSON.parse(propOut) as {actionId: string};
      expect(actionId).toBeTruthy();

      // Approve card -> saves memory
      const appRes = createMockRes();
      await handleApproveAction(
        createMockReq({
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        appRes as unknown as Response,
        {
          db: db as never,
          clientId: "cid",
          clientSecret: "csec",
          portalOrigin: PORTAL_ORIGIN,
          allowedOrigins: [PORTAL_ORIGIN],
          nowMs: () => NOW_MS,
        },
        actionId
      );
      expect(appRes.statusCode).toBe(200);

      // List via API
      const listRes = createMockRes();
      await handleListMemories(
        createMockReq({
          method: "GET",
          headers: {Cookie: `__session=${rawSession}`},
        }),
        listRes as unknown as Response,
        {db: db as never, nowMs: () => NOW_MS}
      );
      const listed = (
        listRes.body as {memories: Array<{memoryId: string; text: string}>}
      ).memories;
      expect(listed).toHaveLength(1);
      expect(listed[0].text).toBe(secretPhrase);

      // Update via PATCH
      const patchRes = createMockRes();
      await handleUpdateMemory(
        createMockReq({
          method: "PATCH",
          body: {text: "מעדיף טיסות בוקר ישירות"},
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        patchRes as unknown as Response,
        {
          db: db as never,
          portalOrigin: PORTAL_ORIGIN,
          allowedOrigins: [PORTAL_ORIGIN],
          nowMs: () => NOW_MS,
        },
        listed[0].memoryId
      );
      expect(patchRes.statusCode).toBe(200);

      // Forget everything via DELETE /assistant/api/memories
      const delAllRes = createMockRes();
      await handleDeleteAllMemories(
        createMockReq({
          method: "DELETE",
          headers: {Origin: PORTAL_ORIGIN, Cookie: `__session=${rawSession}`},
        }),
        delAllRes as unknown as Response,
        {
          db: db as never,
          portalOrigin: PORTAL_ORIGIN,
          allowedOrigins: [PORTAL_ORIGIN],
          nowMs: () => NOW_MS,
        }
      );
      expect(delAllRes.statusCode).toBe(200);
      expect(
        await purgeAllUserMemories(db as never, "userC")
      ).toBe(0);

      // Verify zero-PII logs
      const allLogs = JSON.stringify(vi.mocked(logger.info).mock.calls);
      expect(allLogs).toContain("memory.proposed");
      expect(allLogs).toContain("memory.saved");
      expect(allLogs).toContain("memory.purged_all");
      expect(allLogs).not.toContain(secretPhrase);
      expect(allLogs).not.toContain("טיסות");
    });
});
