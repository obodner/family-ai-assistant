import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response as ExpressResponse} from "express";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  DRIVE_FILE_SCOPE,
  executeAddExpenseReceipt,
  findDuplicateExpenseWarning,
  handleSetExpensesFolder,
} from "../handlers/drive.js";
import {sha256Hex} from "../handlers/magicLink.js";
import {executeWorkspaceTool} from "../tools/workspaceTools.js";
import {
  DRIVE_MIME_FOLDER,
  DRIVE_MIME_SHEET,
  GoogleOAuthSecret,
} from "../types/schema.js";
import {
  checkExpenseCategoryExists,
  sanitizeDriveFileName,
  sanitizeSheetCellValue,
} from "../utils/expenseCategories.js";
import {KmsClientLike} from "../utils/kms.js";

const PORTAL_ORIGIN = "https://assistant.mytiktak.com";
const NOW_MS = Date.UTC(2026, 11, 13, 18, 0, 0);
const SESS_A = "a".repeat(40);

/**
 * Creates a minimal Express-compatible mock Response.
 * @return {object} Mock response object.
 */
function createMockRes() {
  const res = {
    statusCode: 200,
    body: null as unknown,
    headers: {} as Record<string, string>,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(data: unknown) {
      res.body = data;
      return res;
    },
    setHeader(name: string, val: string) {
      res.headers[name.toLowerCase()] = val;
    },
  };
  return res;
}

interface FakeDocRef {
  id: string;
  path: string;
  collection: (sub: string) => FakeColRef;
  get: () => Promise<{
    exists: boolean;
    id: string | undefined;
    data: () => Record<string, unknown> | undefined;
  }>;
  set: (
    data: Record<string, unknown>,
    opts?: {merge?: boolean}
  ) => Promise<void>;
  update: (data: Record<string, unknown>) => Promise<void>;
  delete: () => Promise<void>;
}

interface FakeColRef {
  where: () => FakeColRef;
  orderBy: () => FakeColRef;
  limit: () => FakeColRef;
  get: () => Promise<{
    empty: boolean;
    size: number;
    docs: Array<{
      id: string;
      data: () => Record<string, unknown>;
      ref: FakeDocRef;
    }>;
  }>;
  doc: (id?: string) => FakeDocRef;
}

/**
 * Creates an in-memory Firestore mock backed by a Map.
 * @param {Map<string, Record<string, unknown>>} store Backing map.
 * @return {Firestore} Fake Firestore instance.
 */
function createFakeDb(
  store: Map<string, Record<string, unknown>>
): Firestore {
  let idSeq = 0;

  /**
   * Builds a fake DocumentReference.
   * @param {string} path Document path.
   * @return {FakeDocRef} Fake doc ref.
   */
  function makeDocRef(path: string): FakeDocRef {
    return {
      id: path.split("/").pop() || "doc",
      path,
      collection(sub: string) {
        return makeColRef(`${path}/${sub}`);
      },
      async get() {
        const data = store.get(path);
        return {
          exists: data !== undefined,
          id: path.split("/").pop(),
          data: () => data,
        };
      },
      async set(data: Record<string, unknown>, opts?: {merge?: boolean}) {
        const prev = opts?.merge ? (store.get(path) ?? {}) : {};
        store.set(path, {...prev, ...data});
      },
      async update(data: Record<string, unknown>) {
        const prev = store.get(path) ?? {};
        store.set(path, {...prev, ...data});
      },
      async delete() {
        store.delete(path);
      },
    };
  }

  /**
   * Builds a fake CollectionReference.
   * @param {string} colPath Collection path.
   * @return {FakeColRef} Fake collection ref.
   */
  function makeColRef(colPath: string): FakeColRef {
    const col: FakeColRef = {
      where: () => col,
      orderBy: () => col,
      limit: () => col,
      async get() {
        const prefix = `${colPath}/`;
        const docs = [...store.entries()]
          .filter(
            ([k]) =>
              k.startsWith(prefix) && !k.slice(prefix.length).includes("/")
          )
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            data: () => v,
            ref: makeDocRef(k),
          }));
        return {empty: docs.length === 0, size: docs.length, docs};
      },
      doc(id?: string) {
        const docId = id ?? `auto_${++idSeq}`;
        return makeDocRef(`${colPath}/${docId}`);
      },
    };
    return col;
  }

  return {
    collection: (name: string) => makeColRef(name),
    runTransaction: async <T>(
      fn: (tx: {
        get: (ref: FakeDocRef) => ReturnType<FakeDocRef["get"]>;
        update: (ref: FakeDocRef, d: Record<string, unknown>) => Promise<void>;
        set: (
          ref: FakeDocRef,
          d: Record<string, unknown>,
          opts?: {merge?: boolean}
        ) => Promise<void>;
        delete: (ref: FakeDocRef) => Promise<void>;
      }) => Promise<T>
    ) =>
      fn({
        get: (ref) => ref.get(),
        update: (ref, data) => ref.update(data),
        set: (ref, data, opts) => ref.set(data, opts),
        delete: (ref) => ref.delete(),
      }),
  } as unknown as Firestore;
}

/**
 * Creates a deterministic in-memory KMS mock.
 * @return {KmsClientLike} Fake KMS client.
 */
function makeFakeKms(): KmsClientLike {
  return {
    async encrypt({plaintext, additionalAuthenticatedData}) {
      const aad = additionalAuthenticatedData ?
        Buffer.from(additionalAuthenticatedData).toString("utf8") :
        "";
      return [
        {
          ciphertext: Buffer.from(
            `${aad}:${Buffer.from(plaintext).toString("utf8")}`
          ),
        },
        undefined,
        undefined,
      ];
    },
    async decrypt({ciphertext, additionalAuthenticatedData}) {
      const s = Buffer.from(ciphertext).toString("utf8");
      const aad = additionalAuthenticatedData ?
        Buffer.from(additionalAuthenticatedData).toString("utf8") :
        "";
      const prefix = `${aad}:`;
      return [
        {plaintext: Buffer.from(s.slice(prefix.length))},
        undefined,
        undefined,
      ];
    },
  };
}

describe("Receipt Capture & Expenses Sheet", () => {
  let store: Map<string, Record<string, unknown>>;
  let db: Firestore;
  const kmsClient = makeFakeKms();

  beforeEach(() => {
    store = new Map();
    db = createFakeDb(store);

    const encToken = Buffer.from("userA:refresh_tok_a").toString("base64");
    const secret: GoogleOAuthSecret = {
      encryptedRefreshToken: encToken,
      scopes: [DRIVE_FILE_SCOPE],
      googleSub: "sub_userA",
      needsReconnect: false,
      updatedAt: Timestamp.fromMillis(NOW_MS),
    };
    store.set(
      "users/userA/secrets/google_oauth",
      secret as unknown as Record<string, unknown>
    );
    store.set("users/userA/config/preferences", {
      driveEnabled: true,
      driveLevel: "act",
      driveWorkspaceFolderId: "wsFolder123",
      expensesSheetId: "sheetExpenses1",
      expensesSheetName: "הוצאות 2026",
    });
    store.set("users/userA/drive_files/sheetExpenses1", {
      fileId: "sheetExpenses1",
      name: "הוצאות 2026",
      mimeType: DRIVE_MIME_SHEET,
      fileType: "sheet",
      webViewLink: "https://docs.google.com/spreadsheets/d/sheetExpenses1/edit",
      modifiedTime: "2026-12-12T10:00:00Z",
      source: "picked",
      addedAt: Timestamp.fromMillis(NOW_MS),
    });
    store.set(`web_sessions/${sha256Hex(SESS_A)}`, {
      userId: "userA",
      expiresAt: Timestamp.fromMillis(NOW_MS + 3600_000),
      lastAuthAt: Timestamp.fromMillis(NOW_MS),
      createdAt: Timestamp.fromMillis(NOW_MS),
    });
  });

  it("validates fixed Hebrew expense categories and flags missing ones", () => {
    expect(checkExpenseCategoryExists("רכב ותחבורה", "דלק")).toEqual({
      groupExists: true,
      typeExists: true,
    });
    expect(
      checkExpenseCategoryExists("ציוד וחומרי גלם", "חומרי עבודה - שוטף")
    ).toEqual({
      groupExists: true,
      typeExists: true,
    });
    expect(checkExpenseCategoryExists("רכב ותחבורה", "חניה")).toEqual({
      groupExists: true,
      typeExists: false,
    });
    expect(checkExpenseCategoryExists("קבוצה חדשה", "סוג חדש")).toEqual({
      groupExists: false,
      typeExists: false,
    });
  });

  it("sanitizes formula injection and Drive filenames", () => {
    expect(sanitizeSheetCellValue("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(sanitizeSheetCellValue("+123")).toBe("'+123");
    expect(sanitizeSheetCellValue("-123")).toBe("'-123");
    expect(sanitizeSheetCellValue("@SUM(A1)")).toBe("'@SUM(A1)");
    expect(sanitizeSheetCellValue("פז\nדלק")).toBe("פז דלק");
    expect(sanitizeDriveFileName("פז / תחנה:1*?.pdf")).toBe("פז תחנה 1 .pdf");
  });

  it("detects duplicate receipts by invoice, date+time, or date+amount", () => {
    const headers = [
      "קבוצת הוצאות",
      "סוג ההוצאה",
      "ספק",
      "מספר חשבונית",
      "תאריך חשבונית",
      "סכום הוצאה",
      "תמונה",
      "תאור",
    ];
    const rows = [
      [
        "רכב ותחבורה",
        "דלק",
        "פז קמעונאות",
        "INV-100",
        "1/1/2026",
        "₪339.10",
        "",
        "תדלוק · 14:22",
      ],
    ];

    expect(
      findDuplicateExpenseWarning(headers, rows, {
        vendor: "פז קמעונאות",
        invoiceDate: "1/1/2026",
        invoiceNumber: "INV-100",
        amount: 339.1,
      })
    ).toContain("INV-100");

    expect(
      findDuplicateExpenseWarning(headers, rows, {
        vendor: "פז קמעונאות",
        invoiceDate: "1/1/2026",
        invoiceTime: "14:22",
        amount: 200,
      })
    ).toContain("14:22");

    expect(
      findDuplicateExpenseWarning(headers, rows, {
        vendor: "פז קמעונאות",
        invoiceDate: "2/1/2026",
        invoiceTime: "09:00",
        amount: 339.1,
      })
    ).toBeNull();
  });

  it("proposes add_expense_receipt and holds attachment", async () => {
    store.set("ephemeral_attachments/att_12345678", {
      userId: "userA",
      mimeType: "image/jpeg",
      dataBase64: Buffer.from("fake-jpg").toString("base64"),
      byteSize: 8,
      createdAt: Timestamp.fromMillis(NOW_MS),
      expiresAt: Timestamp.fromMillis(NOW_MS + 300_000),
    });

    const okMockFetch = vi.fn(async (url: string) => {
      if (url.includes("/values/")) {
        return new Response(
          JSON.stringify({
            values: [
              [
                "קבוצת הוצאות",
                "סוג ההוצאה",
                "ספק",
                "מספר חשבונית",
                "תאריך חשבונית",
                "סכום הוצאה",
                "תמונה",
                "תאור",
              ],
            ],
          }),
          {status: 200}
        );
      }
      return new Response(
        JSON.stringify({sheets: [{properties: {title: "הוצאות"}}]}),
        {status: 200}
      );
    }) as unknown as typeof fetch;

    const rawResult = await executeWorkspaceTool(
      {
        db,
        clientId: "cid",
        clientSecret: "csec",
        kmsClient,
        fetchFn: okMockFetch,
        getAccessToken: async () => "tok_a",
        attachmentId: "att_12345678",
        attachmentMimeType: "image/jpeg",
      },
      "userA",
      "propose_add_expense_receipt",
      {
        expenseGroup: "רכב ותחבורה",
        expenseType: "חניה",
        vendor: "אחוזות החוף",
        invoiceNumber: "5512",
        invoiceDate: "13/12/2026",
        invoiceTime: "10:15",
        amount: 45,
        description: "חניה בתל אביב",
      }
    );

    const parsed = JSON.parse(rawResult);
    expect(parsed.status).toBe("awaiting_user_approval");
    expect(parsed.isNewCategoryOrType).toBe(true);
    expect(parsed.targetFolderName).toBe("קבלות 2026");
    expect(parsed.receiptFileName).toBe("אחוזות החוף 13-12-2026.jpg");

    const att = store.get("ephemeral_attachments/att_12345678");
    expect(att?.heldForPendingAction).toBe(true);
    expect(att?.pendingActionId).toBe(parsed.actionId);
  });

  it("uploads to Drive, appends Sheet, deletes attachment", async () => {
    store.set("ephemeral_attachments/att_87654321", {
      userId: "userA",
      mimeType: "application/pdf",
      dataBase64: Buffer.from("fake-pdf").toString("base64"),
      byteSize: 8,
      heldForPendingAction: true,
      createdAt: Timestamp.fromMillis(NOW_MS),
      expiresAt: Timestamp.fromMillis(NOW_MS + 900_000),
    });

    let appendedBody: {values: Array<Array<string | number>>} = {values: []};
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/drive/v3/files/wsFolder123")) {
        return new Response(
          JSON.stringify({id: "wsFolder123", trashed: false}),
          {status: 200}
        );
      }
      if (url.includes("/drive/v3/files?q=")) {
        return new Response(JSON.stringify({files: []}), {status: 200});
      }
      if (url.endsWith("/drive/v3/files?fields=id,name")) {
        return new Response(
          JSON.stringify({id: "yearFolder2026", name: "קבלות 2026"}),
          {status: 200}
        );
      }
      if (url.includes("/upload/drive/v3/files")) {
        return new Response(
          JSON.stringify({
            id: "uploadedFile99",
            name: "פז 01-01-2026.pdf",
            webViewLink: "https://drive.google.com/file/d/uploadedFile99/view",
          }),
          {status: 200}
        );
      }
      if (url.includes("?fields=sheets(properties(title))")) {
        return new Response(
          JSON.stringify({sheets: [{properties: {title: "הוצאות"}}]}),
          {status: 200}
        );
      }
      if (url.includes(":append")) {
        appendedBody = JSON.parse(String(init?.body || "{}"));
        return new Response(JSON.stringify({updates: {updatedRows: 1}}), {
          status: 200,
        });
      }
      if (url.includes("/values/")) {
        return new Response(
          JSON.stringify({
            values: [
              [
                "קבוצת הוצאות",
                "סוג ההוצאה",
                "ספק",
                "מספר חשבונית",
                "תאריך חשבונית",
                "סכום הוצאה",
                "תמונה",
                "תאור",
              ],
            ],
          }),
          {status: 200}
        );
      }
      return new Response("{}", {status: 404});
    }) as unknown as typeof fetch;

    const result = await executeAddExpenseReceipt(
      db,
      "userA",
      "tok_a",
      {
        sheetId: "sheetExpenses1",
        attachmentId: "att_87654321",
        receiptFileName: "פז 01-01-2026.pdf",
        expenseGroup: "רכב ותחבורה",
        expenseType: "דלק",
        vendor: "=פז",
        invoiceNumber: "INV-1",
        invoiceDate: "1/1/2026",
        invoiceTime: "08:30",
        amount: 339.1,
        description: "תדלוק",
      },
      mockFetch,
      NOW_MS,
      "wsFolder123"
    );

    expect(result.receiptUrl).toBe(
      "https://drive.google.com/file/d/uploadedFile99/view"
    );
    expect(result.folderName).toBe("קבלות 2026");
    expect(appendedBody?.values[0][2]).toBe("'=פז");
    expect(appendedBody?.values[0][5]).toBe(339.1);
    expect(String(appendedBody?.values[0][6])).toContain("=HYPERLINK(");
    expect(String(appendedBody?.values[0][7])).toContain("08:30");
    // Ephemeral attachment deleted only after verified upload + append
    expect(store.has("ephemeral_attachments/att_87654321")).toBe(false);
  });

  it("preserves ephemeral attachment if Drive upload fails", async () => {
    store.set("ephemeral_attachments/att_failcase", {
      userId: "userA",
      mimeType: "image/jpeg",
      dataBase64: Buffer.from("fake-jpg").toString("base64"),
      byteSize: 8,
      heldForPendingAction: true,
      createdAt: Timestamp.fromMillis(NOW_MS),
      expiresAt: Timestamp.fromMillis(NOW_MS + 900_000),
    });

    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/drive/v3/files/wsFolder123")) {
        return new Response(
          JSON.stringify({id: "wsFolder123", trashed: false}),
          {status: 200}
        );
      }
      if (url.includes("/drive/v3/files?q=")) {
        return new Response(
          JSON.stringify({
            files: [{id: "yearFolder2026", name: "קבלות 2026"}],
          }),
          {status: 200}
        );
      }
      if (url.includes("/upload/drive/v3/files")) {
        return new Response("Internal Error", {status: 500});
      }
      return new Response("{}", {status: 404});
    }) as unknown as typeof fetch;

    await expect(
      executeAddExpenseReceipt(
        db,
        "userA",
        "tok_a",
        {
          sheetId: "sheetExpenses1",
          attachmentId: "att_failcase",
          receiptFileName: "פז 01-01-2026.jpg",
          expenseGroup: "רכב ותחבורה",
          expenseType: "דלק",
          vendor: "פז",
          invoiceNumber: "",
          invoiceDate: "1/1/2026",
          amount: 100,
          description: "דלק",
        },
        mockFetch,
        NOW_MS,
        "wsFolder123"
      )
    ).rejects.toThrow("DRIVE_UPLOAD_RECEIPT_HTTP_500");

    // Must still exist for retry!
    expect(store.has("ephemeral_attachments/att_failcase")).toBe(true);
  });

  it("sets and clears custom Picker-selected expenses folder", async () => {
    const req = {
      method: "POST",
      headers: {
        origin: PORTAL_ORIGIN,
        cookie: `__session=${SESS_A}`,
      },
      get(name: string) {
        const key = name.toLowerCase();
        if (key === "origin") return PORTAL_ORIGIN;
        if (key === "cookie") return `__session=${SESS_A}`;
        return undefined;
      },
      body: {folderId: "customFolder99"},
    } as unknown as Request;
    const res = createMockRes();

    await handleSetExpensesFolder(req, res as unknown as ExpressResponse, {
      db,
      clientId: "cid",
      clientSecret: "csec",
      kmsClient,
      allowedOrigins: [PORTAL_ORIGIN],
      getAccessToken: async () => "tok_a",
      fetchFn: vi.fn(async () =>
        new Response(
          JSON.stringify({
            id: "customFolder99",
            name: "קבלות עסק",
            mimeType: DRIVE_MIME_FOLDER,
            trashed: false,
          }),
          {status: 200}
        )
      ) as unknown as typeof fetch,
      nowMs: () => NOW_MS,
    });

    expect(res.statusCode).toBe(200);
    const prefs = store.get("users/userA/config/preferences");
    expect(prefs?.expensesReceiptsFolderId).toBe("customFolder99");
    expect(prefs?.expensesReceiptsFolderName).toBe("קבלות עסק");
  });
});
