import {Firestore, Timestamp} from "firebase-admin/firestore";
import {describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {executeWorkspaceTool} from "../tools/workspaceTools.js";
import {GoogleOAuthSecret} from "../types/schema.js";
import {KmsClientLike} from "../utils/kms.js";
import {
  detectCalendarCollisions,
  detectSimilarTasks,
  ExistingCalendarEvent,
  isPhysicalLocation,
} from "../utils/scheduleCollision.js";

const NOW_MS = Date.UTC(2026, 11, 13, 18, 0, 0);

/**
 * Creates a minimal in-memory Firestore mock.
 * @param {Map<string, Record<string, unknown>>} store Backing map.
 * @return {Firestore} Fake Firestore instance.
 */
function createFakeDb(
  store: Map<string, Record<string, unknown>>
): Firestore {
  let seq = 0;

  /**
   * Creates a fake DocumentReference.
   * @param {string} path Document path.
   * @return {object} Fake doc ref.
   */
  function makeDoc(path: string): unknown {
    return {
      id: path.split("/").pop() || "doc",
      path,
      collection: (sub: string) => makeCol(`${path}/${sub}`),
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
    };
  }

  /**
   * Creates a fake CollectionReference.
   * @param {string} colPath Collection path.
   * @return {object} Fake col ref.
   */
  function makeCol(colPath: string): unknown {
    const q = {
      where: () => q,
      orderBy: () => q,
      limit: () => q,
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
            ref: makeDoc(k),
          }));
        return {empty: docs.length === 0, size: docs.length, docs};
      },
      doc: (id?: string) => makeDoc(`${colPath}/${id ?? `auto_${++seq}`}`),
    };
    return q;
  }

  return {
    collection: (name: string) => makeCol(name),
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

describe("Schedule & Task Collision Detection", () => {
  it("detects overlapping events and ignores transparent ones", async () => {
    const existing: ExistingCalendarEvent[] = [
      {
        id: "ev1",
        summary: "פגישת צוות",
        startIso: "2026-12-14T09:00:00+02:00",
        endIso: "2026-12-14T10:00:00+02:00",
      },
      {
        id: "ev2",
        summary: "תזכורת חופשית",
        startIso: "2026-12-14T09:30:00+02:00",
        endIso: "2026-12-14T10:30:00+02:00",
        transparency: "transparent",
      },
    ];

    const warnings = await detectCalendarCollisions(
      {
        title: "שיחה",
        startIso: "2026-12-14T09:30:00+02:00",
        endIso: "2026-12-14T10:30:00+02:00",
      },
      existing
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("פגישת צוות");
  });

  it("detects infeasible travel between Tel Aviv and Haifa", async () => {
    const existing: ExistingCalendarEvent[] = [
      {
        id: "evTlv",
        summary: "פגישה בתל אביב",
        startIso: "2026-12-14T09:00:00+02:00",
        endIso: "2026-12-14T10:00:00+02:00",
        location: "תל אביב",
      },
    ];

    const warnings = await detectCalendarCollisions(
      {
        title: "פגישה בחיפה",
        startIso: "2026-12-14T10:00:00+02:00",
        endIso: "2026-12-14T11:00:00+02:00",
        location: "חיפה",
      },
      existing
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("זמן נסיעה לא מספיק");
    expect(warnings[0]).toContain("80");
  });

  it("ignores virtual locations like Zoom for travel checks", () => {
    expect(isPhysicalLocation("https://zoom.us/j/123")).toBe(false);
    expect(isPhysicalLocation("פגישת זום")).toBe(false);
    expect(isPhysicalLocation("חיפה, מת\"ם")).toBe(true);
  });

  it("detects all-day events and unusual late-night hours", async () => {
    const existing: ExistingCalendarEvent[] = [
      {
        id: "allday1",
        summary: "חופשה באילת",
        startIso: "2026-12-14",
        endIso: "2026-12-15",
        isAllDay: true,
      },
    ];

    const warnings = await detectCalendarCollisions(
      {
        title: "ישיבה",
        startIso: "2026-12-14T02:00:00+02:00",
        endIso: "2026-12-14T03:00:00+02:00",
      },
      existing
    );

    expect(warnings.some((w) => w.includes("שעה חריגה"))).toBe(true);
    expect(warnings.some((w) => w.includes("אירוע יום שלם"))).toBe(true);
  });

  it("detects similar open tasks", () => {
    const warnings = detectSimilarTasks("לקנות חלב בסופר", [
      {title: "קניית חלב בסופר"},
      {title: "לשלם ארנונה"},
    ]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("קניית חלב בסופר");
  });

  it("downgrades create_event to card on travel conflict", async () => {
    const store = new Map<string, Record<string, unknown>>();
    const db = createFakeDb(store);
    const kmsClient = makeFakeKms();
    const encToken = Buffer.from("userA:refresh_tok_a").toString("base64");
    const secret: GoogleOAuthSecret = {
      encryptedRefreshToken: encToken,
      scopes: ["https://www.googleapis.com/auth/calendar.events"],
      googleSub: "sub_userA",
      needsReconnect: false,
      updatedAt: Timestamp.fromMillis(NOW_MS),
    };
    store.set(
      "users/userA/secrets/google_oauth",
      secret as unknown as Record<string, unknown>
    );
    store.set("users/userA/config/preferences", {
      calendarEnabled: true,
      calendarLevel: "act",
      familySharedEnabled: false,
    });

    const mockFetch = vi.fn(async (url: string) => {
      if (url.includes("/calendars/primary/events?")) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: "evTlv",
                summary: "פגישת בוקר",
                location: "תל אביב",
                start: {dateTime: "2026-12-14T09:00:00+02:00"},
                end: {dateTime: "2026-12-14T10:00:00+02:00"},
              },
            ],
          }),
          {status: 200}
        );
      }
      return new Response("{}", {status: 500});
    }) as unknown as typeof fetch;

    const raw = await executeWorkspaceTool(
      {
        db,
        clientId: "cid",
        clientSecret: "csec",
        kmsClient,
        fetchFn: mockFetch,
        getAccessToken: async () => "tok_a",
        requireWriteApproval: false,
      },
      "userA",
      "create_event",
      {
        title: "פגישה בחיפה",
        startIso: "2026-12-14T10:00:00+02:00",
        endIso: "2026-12-14T11:00:00+02:00",
        location: "חיפה",
      }
    );

    const parsed = JSON.parse(raw);
    expect(parsed.status).toBe("awaiting_user_approval");
    expect(parsed.conflictWarnings).toHaveLength(1);
    expect(parsed.conflictWarnings[0]).toContain("זמן נסיעה לא מספיק");
  });
});
