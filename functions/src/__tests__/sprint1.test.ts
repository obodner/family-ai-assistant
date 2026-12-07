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

import {
  handleLogout,
  handleVerifyMagicLink,
  issueMagicLink,
  sha256Hex,
} from "../handlers/magicLink.js";
import {
  handleOAuthCallback,
  handleOAuthDisconnect,
  handleOAuthStart,
  OAuthClientLike,
} from "../handlers/oauth.js";
import {handleUpdatePreferences} from "../handlers/assistantPortal.js";
import {decryptToken, encryptToken, KmsClientLike} from "../utils/kms.js";
import {sanitizeError} from "../utils/sanitize.js";

const PORTAL_ORIGIN = "https://assistant.mytiktak.com";
const NOW_MS = 1_700_000_000_000;

interface MockRes {
  statusCode: number;
  body: unknown;
  headers: Record<string, string>;
  redirectUrl: string | null;
  status: (code: number) => MockRes;
  json: (data: unknown) => MockRes;
  setHeader: (k: string, v: string) => void;
  redirect: (code: number, url: string) => void;
}

/**
 * Creates a mock Express response.
 * @return {MockRes} Mock response.
 */
function createMockRes(): MockRes {
  return {
    statusCode: 200,
    body: null,
    headers: {},
    redirectUrl: null,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(data: unknown) {
      this.body = data;
      return this;
    },
    setHeader(k: string, v: string) {
      this.headers[k.toLowerCase()] = v;
    },
    redirect(code: number, url: string) {
      this.statusCode = code;
      this.redirectUrl = url;
    },
  };
}

/**
 * Creates a mock Cloud Function Request.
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
 * Creates an in-memory Firestore mock supporting paths, queries, batches,
 * and transactions used in Sprint 1 handlers.
 * @return {object} Mock Firestore and underlying store map.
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
            if (f.op === ">=") {
              const a = val instanceof Timestamp ? val.toMillis() : Number(val);
              const b =
                f.value instanceof Timestamp ?
                  f.value.toMillis() :
                  Number(f.value);
              return a >= b;
            }
            return false;
          });
          if (matches) {
            docs.push({
              id: rest,
              ref: makeDocRef(k),
              data: () => v,
            });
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
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        set(ref: ReturnType<typeof makeDocRef>, data: Record<string, unknown>) {
          ops.push(() => ref.set(data));
        },
        update(
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) {
          ops.push(() => ref.update(data));
        },
        delete(ref: ReturnType<typeof makeDocRef>) {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) {
            await op();
          }
        },
      };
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
      };
      return fn(tx);
    },
  };

  return {db, store};
}

/**
 * Creates a mocked KMS client that enforces AAD matching.
 * @return {KmsClientLike} Mock KMS client.
 */
function createMockKmsClient(): KmsClientLike {
  return {
    async encrypt(req) {
      const aad = Buffer.from(req.additionalAuthenticatedData ?? []).toString();
      const pt = Buffer.from(req.plaintext).toString("utf8");
      const wrapped = JSON.stringify({aad, pt});
      return [{ciphertext: Buffer.from(wrapped, "utf8")}, {}, {}];
    },
    async decrypt(req) {
      const aad = Buffer.from(req.additionalAuthenticatedData ?? []).toString();
      const parsed = JSON.parse(
        Buffer.from(req.ciphertext).toString("utf8")
      ) as {aad: string; pt: string};
      if (parsed.aad !== aad) {
        throw new Error("KMS AAD mismatch");
      }
      return [{plaintext: Buffer.from(parsed.pt, "utf8")}, {}, {}];
    },
  };
}

describe("Sprint 1: Magic Links & __session Auth", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("issues #token= via WhatsApp, invalidates old links, & rate-limits",
    async () => {
      const {db, store} = createInMemoryDb();
      const sentUrls: string[] = [];

      const deps = {
        db: db as never,
        portalOrigin: PORTAL_ORIGIN,
        nowMs: () => NOW_MS,
        sendWhatsAppMessage: async (_uid: string, text: string) => {
          sentUrls.push(text);
        },
      };

      await issueMagicLink(deps, "userA");
      await issueMagicLink(deps, "userA");
      await issueMagicLink(deps, "userA");

      await expect(issueMagicLink(deps, "userA")).rejects.toThrow(
        "RATE_LIMIT_EXCEEDED"
      );

      expect(sentUrls).toHaveLength(3);
      expect(sentUrls[0]).toContain(`${PORTAL_ORIGIN}/#token=`);

      const linkDocs = [...store.entries()].filter(([k]) =>
        k.startsWith("magic_links/")
      );
      const unused = linkDocs.filter(([, v]) => v.used === false);
      expect(unused).toHaveLength(1);
    });

  it("enforces Origin, single-use, and __session flags on verify/logout",
    async () => {
      const {db, store} = createInMemoryDb();
      let magicUrl = "";
      const deps = {
        db: db as never,
        portalOrigin: PORTAL_ORIGIN,
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
        sendWhatsAppMessage: async (_uid: string, text: string) => {
          magicUrl = text;
        },
      };

      await issueMagicLink(deps, "userA");
      const rawToken = magicUrl.split("#token=")[1];

      // Disallowed Origin -> 403
      const badOriginRes = createMockRes();
      await handleVerifyMagicLink(
        createMockReq({
          body: {token: rawToken},
          headers: {Origin: "https://evil.example"},
        }),
        badOriginRes as unknown as Response,
        deps
      );
      expect(badOriginRes.statusCode).toBe(403);

      // Valid Origin -> 200 + __session cookie
      const okRes = createMockRes();
      await handleVerifyMagicLink(
        createMockReq({
          body: {token: rawToken},
          headers: {Origin: PORTAL_ORIGIN},
        }),
        okRes as unknown as Response,
        deps
      );
      expect(okRes.statusCode).toBe(200);
      const cookie = okRes.headers["set-cookie"];
      expect(cookie).toContain("__session=");
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("Secure");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");

      // Replay same token -> 401
      const replayRes = createMockRes();
      await handleVerifyMagicLink(
        createMockReq({
          body: {token: rawToken},
          headers: {Origin: PORTAL_ORIGIN},
        }),
        replayRes as unknown as Response,
        deps
      );
      expect(replayRes.statusCode).toBe(401);

      // Logout deletes web_sessions entry
      const rawSession = cookie.split("__session=")[1].split(";")[0];
      expect(store.has(`web_sessions/${sha256Hex(rawSession)}`)).toBe(true);

      const logoutRes = createMockRes();
      await handleLogout(
        createMockReq({
          headers: {
            Origin: PORTAL_ORIGIN,
            Cookie: `__session=${rawSession}`,
          },
        }),
        logoutRes as unknown as Response,
        deps
      );
      expect(logoutRes.statusCode).toBe(200);
      expect(store.has(`web_sessions/${sha256Hex(rawSession)}`)).toBe(false);
    });
});

describe("Sprint 1: OAuth PKCE, Scopes, KMS AAD & Disconnect", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("binds KMS ciphertext to userId via AAD", async () => {
    const kms = createMockKmsClient();
    const ct = await encryptToken("1//refresh-secret", "userA", kms);
    await expect(decryptToken(ct, "userA", kms)).resolves.toBe(
      "1//refresh-secret"
    );
    await expect(decryptToken(ct, "userB", kms)).rejects.toThrow(
      "KMS AAD mismatch"
    );
  });

  it("rejects and revokes forbidden scopes, and rejects cross-session state",
    async () => {
      const {db, store} = createInMemoryDb();
      const rawSession = "s".repeat(40);
      store.set(`web_sessions/${sha256Hex(rawSession)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 60_000),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });

      const revokeSpy = vi.fn(async () => ({}));
      let capturedAuthOpts: Record<string, unknown> = {};
      const mockOAuthClient: OAuthClientLike = {
        generateAuthUrl(opts) {
          capturedAuthOpts = opts as Record<string, unknown>;
          return "https://accounts.google.com/o/oauth2/v2/auth?" +
            `state=${String(opts.state)}`;
        },
        async getToken() {
          return {
            tokens: {
              refresh_token: "1//evil-refresh",
              access_token: "ya29.evil",
              id_token: "id.tok",
              scope:
                "openid https://www.googleapis.com/auth/drive.readonly",
            },
          };
        },
        async verifyIdToken() {
          return {getPayload: () => ({sub: "sub-1", email: "a@gmail.com"})};
        },
        revokeToken: revokeSpy,
      };

      const deps = {
        db: db as never,
        clientId: "client-id",
        portalOrigin: PORTAL_ORIGIN,
        allowedOrigins: [PORTAL_ORIGIN],
        nowMs: () => NOW_MS,
        kmsClient: createMockKmsClient(),
        createOAuthClient: () => mockOAuthClient,
      };

      const startRes = createMockRes();
      await handleOAuthStart(
        createMockReq({
          method: "GET",
          headers: {Cookie: `__session=${rawSession}`},
        }),
        startRes as unknown as Response,
        deps
      );
      expect(startRes.statusCode).toBe(302);
      expect(capturedAuthOpts.include_granted_scopes).toBe(false);
      expect(capturedAuthOpts.code_challenge_method).toBe("S256");

      const state = String(capturedAuthOpts.state);

      // Different session trying to use userA's state -> 401
      const otherSession = "o".repeat(40);
      store.set(`web_sessions/${sha256Hex(otherSession)}`, {
        userId: "userA",
        expiresAt: Timestamp.fromMillis(NOW_MS + 60_000),
        createdAt: Timestamp.fromMillis(NOW_MS),
      });
      const hijackRes = createMockRes();
      await handleOAuthCallback(
        createMockReq({
          method: "GET",
          query: {code: "auth-code", state},
          headers: {Cookie: `__session=${otherSession}`},
        }),
        hijackRes as unknown as Response,
        deps
      );
      expect(hijackRes.statusCode).toBe(401);

      // Valid session but forbidden drive scope -> 403 + revokeToken called
      // Re-create valid state for forbidden scope test
      const startRes2 = createMockRes();
      await handleOAuthStart(
        createMockReq({
          method: "GET",
          headers: {Cookie: `__session=${rawSession}`},
        }),
        startRes2 as unknown as Response,
        deps
      );
      const state2 = String(capturedAuthOpts.state);

      const badScopeRes = createMockRes();
      await handleOAuthCallback(
        createMockReq({
          method: "GET",
          query: {code: "auth-code", state: state2},
          headers: {Cookie: `__session=${rawSession}`},
        }),
        badScopeRes as unknown as Response,
        deps
      );
      expect(badScopeRes.statusCode).toBe(403);
      expect(revokeSpy).toHaveBeenCalledWith("1//evil-refresh");
      expect(store.has("users/userA/secrets/google_oauth")).toBe(false);
    });

  it("encrypts token with KMS, handles partial grants, logs zero tokens, " +
    "& disconnects",
  async () => {
    const {db, store} = createInMemoryDb();
    const rawSession = "s".repeat(40);
    const secretRefresh = "1//super-secret-refresh-token";
    store.set(`web_sessions/${sha256Hex(rawSession)}`, {
      userId: "userA",
      expiresAt: Timestamp.fromMillis(NOW_MS + 60_000),
      createdAt: Timestamp.fromMillis(NOW_MS),
    });
    store.set("users/userA", {
      phoneE164: "+972501234567",
      displayName: "Oren",
      familyId: "fam1",
      role: "admin",
    });

    const revokeSpy = vi.fn(async () => ({}));
    let capturedState = "";
    const mockOAuthClient: OAuthClientLike = {
      generateAuthUrl(opts) {
        capturedState = String(opts.state);
        return "https://accounts.google.com/o/oauth2/v2/auth";
      },
      async getToken() {
        return {
          tokens: {
            refresh_token: secretRefresh,
            access_token: "ya29.secret-access",
            id_token: "valid.id.token",
            scope:
              "openid https://www.googleapis.com/auth/gmail.readonly",
          },
        };
      },
      async verifyIdToken() {
        return {
          getPayload: () => ({sub: "google-sub-123", email: "oren@gmail.com"}),
        };
      },
      revokeToken: revokeSpy,
    };

    const deps = {
      db: db as never,
      clientId: "client-id",
      portalOrigin: PORTAL_ORIGIN,
      allowedOrigins: [PORTAL_ORIGIN],
      nowMs: () => NOW_MS,
      kmsClient: createMockKmsClient(),
      createOAuthClient: () => mockOAuthClient,
    };

    await handleOAuthStart(
      createMockReq({
        method: "GET",
        headers: {Cookie: `__session=${rawSession}`},
      }),
      createMockRes() as unknown as Response,
      deps
    );

    const cbRes = createMockRes();
    await handleOAuthCallback(
      createMockReq({
        method: "GET",
        query: {code: "code-ok", state: capturedState},
        headers: {Cookie: `__session=${rawSession}`},
      }),
      cbRes as unknown as Response,
      deps
    );

    expect(cbRes.statusCode).toBe(302);
    expect(cbRes.redirectUrl).toBe(`${PORTAL_ORIGIN}/?connected=1`);

    const secretDoc = store.get("users/userA/secrets/google_oauth");
    expect(secretDoc?.googleSub).toBe("google-sub-123");
    expect(secretDoc?.encryptedRefreshToken).not.toBe(secretRefresh);

    // Preferences update cannot enable calendarEnabled without calendar scope
    const prefRes = createMockRes();
    await handleUpdatePreferences(
      createMockReq({
        body: {
          gmailEnabled: true,
          calendarEnabled: true,
          tasksEnabled: false,
          familySharedEnabled: true,
        },
        headers: {
          Origin: PORTAL_ORIGIN,
          Cookie: `__session=${rawSession}`,
        },
      }),
      prefRes as unknown as Response,
      deps
    );
    expect(prefRes.statusCode).toBe(200);
    expect(prefRes.body).toMatchObject({
      status: "updated",
      preferences: {
        gmailEnabled: true,
        calendarEnabled: false,
        tasksEnabled: false,
        familySharedEnabled: true,
      },
    });

    // Disconnect revokes & deletes secret
    const discRes = createMockRes();
    await handleOAuthDisconnect(
      createMockReq({
        headers: {
          Origin: PORTAL_ORIGIN,
          Cookie: `__session=${rawSession}`,
        },
      }),
      discRes as unknown as Response,
      deps
    );
    expect(discRes.statusCode).toBe(200);
    expect(revokeSpy).toHaveBeenCalledWith(secretRefresh);
    expect(store.has("users/userA/secrets/google_oauth")).toBe(false);

    const allLogs = [
      ...vi.mocked(logger.info).mock.calls,
      ...vi.mocked(logger.warn).mock.calls,
      ...vi.mocked(logger.error).mock.calls,
    ]
      .map((c) => JSON.stringify(c))
      .join("\n");
    expect(allLogs).not.toContain(secretRefresh);
    expect(allLogs).not.toContain("ya29.secret-access");
  });

  it("scrubs tokens and phone numbers in sanitizeError", () => {
    const err = new Error(
      "Request failed with Bearer ya29.abc123 and refresh_token=1//xyz " +
        "for +972501234567"
    );
    const safe = sanitizeError(err);
    expect(safe.message).not.toContain("ya29.abc123");
    expect(safe.message).not.toContain("1//xyz");
    expect(safe.message).not.toContain("+972501234567");
  });
});
