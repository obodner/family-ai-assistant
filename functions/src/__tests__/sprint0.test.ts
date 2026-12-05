import * as crypto from "crypto";
import * as fs from "fs";
import * as path from "path";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";
import {doc, getDoc, setDoc} from "firebase/firestore";
import {Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {handleWhatsappProxy} from "../handlers/whatsappProxy.js";

const TEST_SECRET = "super-secret-hmac-key-for-sprint0-tests";
const NOW_SEC = 1_700_000_000;

/**
 * Computes a valid X-Internal-Proxy-Sig header over `${timestamp}.${rawBody}`.
 * @param {string} rawBody Raw JSON string.
 * @param {string} timestamp Unix epoch seconds string.
 * @param {string} secret HMAC secret.
 * @return {string} Hex HMAC-SHA256 digest.
 */
function signPayload(
  rawBody: string,
  timestamp: string,
  secret = TEST_SECRET
): string {
  return crypto
    .createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
}

interface MockResponse {
  statusCode: number;
  body: unknown;
  status: (code: number) => MockResponse;
  json: (data: unknown) => MockResponse;
}

/**
 * Creates a minimal Express-compatible mock Response.
 * @return {MockResponse} Mock response object.
 */
function createMockRes(): MockResponse {
  const res: MockResponse = {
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
  return res;
}

/**
 * Creates a minimal Cloud Functions v2 Request mock.
 * @param {object} opts Request options.
 * @return {Request} Mocked Request.
 */
function createMockReq(opts: {
  method?: string;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string | undefined>;
}): Request {
  const headers: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  const rawStr = opts.rawBody ?? JSON.stringify(opts.body ?? {});
  return {
    method: opts.method ?? "POST",
    body: opts.body,
    rawBody: Buffer.from(rawStr, "utf8"),
    get(name: string) {
      return headers[name.toLowerCase()];
    },
  } as unknown as Request;
}

/**
 * Creates an in-memory mock Firestore tailored for handleWhatsappProxy tests.
 * @param {Record<string, {phoneE164: string}>} users Seeded users map.
 * @return {object} Mock Firestore & session store.
 */
function createMockDb(users: Record<string, {phoneE164: string}>) {
  const sessions = new Map<string, Record<string, unknown>>();

  const db = {
    collection(colName: string) {
      if (colName !== "users") {
        throw new Error(`Unexpected collection: ${colName}`);
      }
      return {
        where(_field: string, _op: string, value: string) {
          return {
            limit() {
              return {
                async get() {
                  const matched = Object.entries(users).filter(
                    ([, u]) => u.phoneE164 === value
                  );
                  return {
                    empty: matched.length === 0,
                    docs: matched.map(([id, data]) => ({
                      id,
                      data: () => data,
                    })),
                  };
                },
              };
            },
          };
        },
        doc(userId: string) {
          return {
            collection(subCol: string) {
              return {
                doc(docId: string) {
                  const key = `${userId}/${subCol}/${docId}`;
                  return {key};
                },
              };
            },
          };
        },
      };
    },
    async runTransaction(
      fn: (tx: {
        get: (ref: {key: string}) => Promise<{
          exists: boolean;
          data: () => Record<string, unknown> | undefined;
        }>;
        set: (ref: {key: string}, data: Record<string, unknown>) => void;
      }) => Promise<void>
    ) {
      const tx = {
        async get(ref: {key: string}) {
          const data = sessions.get(ref.key);
          return {
            exists: Boolean(data),
            data: () => data,
          };
        },
        set(ref: {key: string}, data: Record<string, unknown>) {
          sessions.set(ref.key, data);
        },
      };
      await fn(tx);
    },
  };

  return {db, sessions};
}

describe("Sprint 0: /proxy/whatsapp security & routing", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("rejects requests missing X-Internal-Proxy-Sig with 401", async () => {
    const {db} = createMockDb({});
    const payload = {
      messageId: "msg-1",
      from: "+972501234567",
      text: "hello",
      timestamp: NOW_SEC,
    };
    const req = createMockReq({
      body: payload,
      headers: {"X-Timestamp": String(NOW_SEC)},
    });
    const res = createMockRes();

    await handleWhatsappProxy(req, res as unknown as Response, {
      db: db as never,
      getSecret: () => TEST_SECRET,
      nowSeconds: () => NOW_SEC,
    });

    expect(res.statusCode).toBe(401);
  });

  it("rejects requests with an invalid HMAC signature with 401", async () => {
    const {db} = createMockDb({});
    const payload = {
      messageId: "msg-2",
      from: "+972501234567",
      text: "hello",
      timestamp: NOW_SEC,
    };
    const req = createMockReq({
      body: payload,
      headers: {
        "X-Timestamp": String(NOW_SEC),
        "X-Internal-Proxy-Sig": "0".repeat(64),
      },
    });
    const res = createMockRes();

    await handleWhatsappProxy(req, res as unknown as Response, {
      db: db as never,
      getSecret: () => TEST_SECRET,
      nowSeconds: () => NOW_SEC,
    });

    expect(res.statusCode).toBe(401);
  });

  it("rejects X-Timestamp older than 60s with 401", async () => {
    const {db} = createMockDb({});
    const staleTs = String(NOW_SEC - 61);
    const payload = {
      messageId: "msg-3",
      from: "+972501234567",
      text: "hello",
      timestamp: NOW_SEC - 61,
    };
    const rawBody = JSON.stringify(payload);
    const req = createMockReq({
      body: payload,
      rawBody,
      headers: {
        "X-Timestamp": staleTs,
        "X-Internal-Proxy-Sig": signPayload(rawBody, staleTs),
      },
    });
    const res = createMockRes();

    await handleWhatsappProxy(req, res as unknown as Response, {
      db: db as never,
      getSecret: () => TEST_SECRET,
      nowSeconds: () => NOW_SEC,
    });

    expect(res.statusCode).toBe(401);
  });

  it("ignores unregistered phone numbers without leaking status", async () => {
    const {db} = createMockDb({
      user_oren: {phoneE164: "+972509999999"},
    });
    const ts = String(NOW_SEC);
    const payload = {
      messageId: "msg-4",
      from: "+972501111111",
      text: "who am I?",
      timestamp: NOW_SEC,
    };
    const rawBody = JSON.stringify(payload);
    const req = createMockReq({
      body: payload,
      rawBody,
      headers: {
        "X-Timestamp": ts,
        "X-Internal-Proxy-Sig": signPayload(rawBody, ts),
      },
    });
    const res = createMockRes();

    await handleWhatsappProxy(req, res as unknown as Response, {
      db: db as never,
      getSecret: () => TEST_SECRET,
      nowSeconds: () => NOW_SEC,
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({status: "ignored"});
  });

  it("resolves userId by phoneE164 and logs zero PII", async () => {
    const infoSpy = vi.mocked(logger.info);
    const warnSpy = vi.mocked(logger.warn);
    const errorSpy = vi.mocked(logger.error);

    const secretPhone = "+972501234567";
    const secretText = "Check my private bank email";
    const {db, sessions} = createMockDb({
      user_noy: {phoneE164: secretPhone},
    });

    const ts = String(NOW_SEC);
    const payload = {
      messageId: "msg-5",
      from: secretPhone,
      text: secretText,
      timestamp: NOW_SEC,
      routingMode: "family_only" as const,
    };
    const rawBody = JSON.stringify(payload);
    const req = createMockReq({
      body: payload,
      rawBody,
      headers: {
        "X-Timestamp": ts,
        "X-Internal-Proxy-Sig": signPayload(rawBody, ts),
      },
    });
    const res = createMockRes();

    await handleWhatsappProxy(req, res as unknown as Response, {
      db: db as never,
      getSecret: () => TEST_SECRET,
      nowSeconds: () => NOW_SEC,
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({status: "accepted", userId: "user_noy"});

    const saved = sessions.get("user_noy/sessions/active") as {
      messages: Array<{role: string; content: string; timestamp: Timestamp}>;
    };
    expect(saved.messages).toHaveLength(1);
    expect(saved.messages[0].content).toBe(secretText);

    const allLogs = [
      ...infoSpy.mock.calls,
      ...warnSpy.mock.calls,
      ...errorSpy.mock.calls,
    ]
      .map((args) => JSON.stringify(args))
      .join("\n");

    expect(allLogs).not.toContain(secretPhone);
    expect(allLogs).not.toContain(secretText);
    expect(allLogs).not.toContain(TEST_SECRET);
  });
});

describe("Sprint 0: firestore.rules IDOR & secrets lockdown", () => {
  let testEnv: RulesTestEnvironment;

  beforeAll(async () => {
    const rulesPath = path.resolve(__dirname, "../../../firestore.rules");
    const rules = fs.readFileSync(rulesPath, "utf8");
    testEnv = await initializeTestEnvironment({
      projectId: "familyai-assistant-test",
      firestore: {
        rules,
        host: "127.0.0.1",
        port: 8080,
      },
    });
  });

  afterAll(async () => {
    if (testEnv) {
      await testEnv.cleanup();
    }
  });

  beforeEach(async () => {
    await testEnv.clearFirestore();
    await testEnv.withSecurityRulesDisabled(async (context) => {
      const adminDb = context.firestore();
      await setDoc(doc(adminDb, "users/userA"), {
        phoneE164: "+972501111111",
        displayName: "User A",
        familyId: "fam1",
        role: "admin",
      });
      await setDoc(doc(adminDb, "users/userA/secrets/google_oauth"), {
        encryptedRefreshToken: "kms-ciphertext",
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
      });
      await setDoc(doc(adminDb, "users/userB/config/preferences"), {
        gmailEnabled: true,
        calendarEnabled: false,
        tasksEnabled: false,
        familySharedEnabled: true,
      });
      await setDoc(doc(adminDb, "families/fam1"), {
        name: "Family One",
        memberIds: ["userA"],
      });
      await setDoc(doc(adminDb, "family_shared/fam1/lists/shopping"), {
        title: "Shopping",
        items: [],
      });
    });
  });

  it("denies unauthenticated access to all collections", async () => {
    const unauthDb = testEnv.unauthenticatedContext().firestore();
    await assertFails(getDoc(doc(unauthDb, "users/userA")));
    await assertFails(
      getDoc(doc(unauthDb, "users/userA/secrets/google_oauth"))
    );
    await assertFails(
      getDoc(doc(unauthDb, "family_shared/fam1/lists/shopping"))
    );
  });

  it("blocks users from reading/writing users/{userId}/secrets", async () => {
    const userADb = testEnv.authenticatedContext("userA").firestore();
    await assertFails(
      getDoc(doc(userADb, "users/userA/secrets/google_oauth"))
    );
    await assertFails(
      setDoc(doc(userADb, "users/userA/secrets/google_oauth"), {
        encryptedRefreshToken: "tampered",
      })
    );
  });

  it("enforces IDOR tenant isolation on users/{userId}/config", async () => {
    const userADb = testEnv.authenticatedContext("userA").firestore();
    await assertSucceeds(
      setDoc(doc(userADb, "users/userA/config/preferences"), {
        gmailEnabled: true,
        calendarEnabled: true,
        tasksEnabled: false,
        familySharedEnabled: true,
      })
    );
    await assertFails(
      getDoc(doc(userADb, "users/userB/config/preferences"))
    );
    await assertFails(
      setDoc(doc(userADb, "users/userB/config/preferences"), {
        gmailEnabled: false,
      })
    );
  });

  it("enforces family membership ACL on family_shared/{familyId}", async () => {
    const userADb = testEnv.authenticatedContext("userA").firestore();
    const outsiderDb = testEnv.authenticatedContext("userC").firestore();

    await assertSucceeds(
      getDoc(doc(userADb, "family_shared/fam1/lists/shopping"))
    );
    await assertFails(
      getDoc(doc(outsiderDb, "family_shared/fam1/lists/shopping"))
    );
    await assertFails(
      setDoc(doc(outsiderDb, "family_shared/fam1/lists/shopping"), {
        title: "Hacked",
        items: [],
      })
    );
  });
});
