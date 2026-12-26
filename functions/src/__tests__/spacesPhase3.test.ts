import {Firestore, Timestamp} from "firebase-admin/firestore";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  promoteRoutineConfirm,
  proposeSpaceSchemaFromRoutine,
  routineUsesGmail,
  validateAndRedactGenericItems,
} from "../handlers/spacePromote.js";
import {
  CreateSpaceRequest,
  RoutineDoc,
  SpaceMetaDoc,
} from "../types/schema.js";

const NOW_MS = Date.UTC(2026, 11, 26, 18, 0, 0);

/**
 * Minimal in-memory Firestore mock for Phase 3 tests.
 * @return {object} db instance and backing map.
 */
function createInMemoryDb() {
  const store = new Map<string, Record<string, unknown>>();

  const makeDocRef = (path: string) => ({
    path,
    id: path.split("/").pop() || "",
    async get() {
      const data = store.get(path);
      return {
        id: path.split("/").pop() || "",
        exists: data !== undefined,
        data: () => (data ? structuredClone(data) : undefined),
        ref: makeDocRef(path),
      };
    },
    async set(data: Record<string, unknown>, opts?: {merge?: boolean}) {
      if (opts?.merge && store.has(path)) {
        store.set(path, {...store.get(path)!, ...structuredClone(data)});
      } else {
        store.set(path, structuredClone(data));
      }
    },
    async update(patch: Record<string, unknown>) {
      if (!store.has(path)) throw new Error(`Missing doc: ${path}`);
      store.set(path, {...store.get(path)!, ...structuredClone(patch)});
    },
    async delete() {
      store.delete(path);
    },
  });

  const makeColRef = (prefix: string) => {
    const filters: Array<{field: string; op: string; val: unknown}> = [];
    const q = {
      where(field: string, op: string, val: unknown) {
        filters.push({field, op, val});
        return q;
      },
      async get() {
        const docs = [];
        for (const [k, v] of store.entries()) {
          if (!k.startsWith(`${prefix}/`)) continue;
          const rest = k.slice(prefix.length + 1);
          if (rest.includes("/")) continue;
          const ok = filters.every((f) => {
            if (f.op === "array-contains") {
              return Array.isArray(v[f.field]) &&
                (v[f.field] as unknown[]).includes(f.val);
            }
            if (f.op === "==") return v[f.field] === f.val;
            return true;
          });
          if (ok) {
            docs.push({
              id: rest,
              exists: true,
              data: () => structuredClone(v),
              ref: makeDocRef(k),
            });
          }
        }
        return {docs};
      },
    };
    return q;
  };

  const db = {
    doc: (p: string) => makeDocRef(p),
    collection: (p: string) => makeColRef(p),
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: async (t: {get: () => Promise<unknown>}) => t.get(),
        set: (r: ReturnType<typeof makeDocRef>, d: Record<string, unknown>) => {
          store.set(r.path, structuredClone(d));
        },
        update: (
          r: ReturnType<typeof makeDocRef>,
          p: Record<string, unknown>
        ) => {
          if (!store.has(r.path)) throw new Error(`Missing doc: ${r.path}`);
          store.set(r.path, {...store.get(r.path)!, ...structuredClone(p)});
        },
      };
      return fn(tx);
    },
  };

  return {db: db as unknown as Firestore, store};
}

const VALID_DRAFT: CreateSpaceRequest = {
  title: "חוגים ופעילויות",
  description: "מעקב שבועי אחר פעילויות הילדים",
  icon: "📅",
  scope: "private",
  noHardDelete: true,
  fields: [
    {key: "day", label: "יום", type: "text", showInCard: true},
    {key: "eventDate", label: "תאריך", type: "date", role: "dueDate"},
    {key: "cost", label: "עלות", type: "currency", role: "primaryAmount"},
  ],
  statuses: [
    {key: "active", label: "מאושר", color: "green", isDefaultManual: true},
    {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
    {key: "cancelled", label: "בוטל", color: "gray", isArchived: true},
  ],
};

describe("Spaces Phase 3 — Promote Routine & Extraction Pipeline", () => {
  let db: Firestore;
  let store: Map<string, Record<string, unknown>>;

  beforeEach(() => {
    const mock = createInMemoryDb();
    db = mock.db;
    store = mock.store;
  });

  it("validates dynamic fields, redacts PII/URLs & drops bad items", () => {
    const space: SpaceMetaDoc = {
      id: "sp_test1234",
      title: "חוגים",
      description: "",
      icon: "📅",
      scope: "private",
      createdBy: "u1",
      fields: VALID_DRAFT.fields,
      statuses: VALID_DRAFT.statuses,
      noHardDelete: true,
      isPaused: false,
      recordCount: 0,
      newCount: 0,
      flagCount: 0,
      statusCounts: {},
      createdAt: Timestamp.fromMillis(NOW_MS),
      updatedAt: Timestamp.fromMillis(NOW_MS),
    };

    const items = validateAndRedactGenericItems(space, [
      {
        name: "חוג כדורגל https://evil.test 052-1234567",
        qualifier: "חמישי",
        fields: {day: "חמישי", eventDate: "2027-01-07", cost: 180},
      },
      // Invalid type for cost -> dropped cleanly
      {
        name: "Bad Item",
        fields: {cost: "not-a-number"},
      },
      // Unknown extra field (strict schema) -> dropped cleanly
      {
        name: "Injected Field",
        fields: {evilKey: "boom"},
      },
    ]);

    expect(items).toHaveLength(1);
    expect(items[0].name).not.toContain("evil.test");
    expect(items[0].name).not.toContain("052-1234567");
    expect(items[0].seedKey).toContain("::חמישי");
  });

  it("rejects unsuitable news digest routines in preview", async () => {
    const routine: RoutineDoc = {
      userId: "u1",
      title: "חדשות AI יומיות",
      prompt: "סכם את 5 החדשות החמות מהעולם",
      allowedSources: ["web_search"],
      allowTaskProposals: false,
      days: [0, 1, 2, 3, 4],
      time: "08:00",
      tz: "Asia/Jerusalem",
      enabled: true,
      nextRunAt: Timestamp.fromMillis(NOW_MS),
      failureCount: 0,
      createdAt: Timestamp.fromMillis(NOW_MS),
    };

    const res = await proposeSpaceSchemaFromRoutine(
      {
        db,
        projectId: "proj",
        portalOrigin: "https://example.com",
        proposeSchema: async () => ({
          suitable: false,
          reasonHe: "שגרה זו מתאימה יותר כסיכום בצ׳אט.",
        }),
      },
      routine
    );
    expect(res.suitable).toBe(false);
    expect(res.reasonHe).toContain("בצ׳אט");
  });

  it("is idempotent on double-tap Confirm and links both sides", async () => {
    store.set("users/u1/routines/rt_1", {
      userId: "u1",
      title: "חוגים",
      prompt: "עקוב אחרי חוגי הילדים",
      allowedSources: ["calendar"],
      enabled: true,
    });

    const ctx = {db, userId: "u1", nowMs: () => NOW_MS};
    const first = await promoteRoutineConfirm(ctx, "rt_1", VALID_DRAFT);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    // Second tap returns existing linked spaceId without duplicating
    const second = await promoteRoutineConfirm(ctx, "rt_1", VALID_DRAFT);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.spaceId).toBe(first.spaceId);
    expect(second.alreadyLinked).toBe(true);

    // Both sides linked
    expect(store.get("users/u1/routines/rt_1")?.linkedSpaceId).toBe(
      first.spaceId
    );
    expect(store.get(`users/u1/spaces/${first.spaceId}`)?.linkedRoutineId).toBe(
      "rt_1"
    );
  });

  it("blocks linking personal Gmail routine to family_shared", async () => {
    store.set("families/fam_1", {memberIds: ["u1", "u2"]});
    store.set("users/u1/routines/rt_gmail", {
      userId: "u1",
      title: "מעקב מיילים",
      prompt: "חפש מיילים מהשבוע האחרון",
      allowedSources: ["gmail"],
      enabled: true,
    });

    const routine = store.get("users/u1/routines/rt_gmail") as unknown as
      RoutineDoc;
    expect(routineUsesGmail(routine)).toBe(true);

    const blocked = await promoteRoutineConfirm(
      {db, userId: "u1", nowMs: () => NOW_MS},
      "rt_gmail",
      {
        ...VALID_DRAFT,
        scope: "family_shared",
        familyId: "fam_1",
      }
    );
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.status).toBe(400);
  });

  it("blocks promoting another user's routine (IDOR)", async () => {
    store.set("users/u1/routines/rt_secret", {
      userId: "u1",
      title: "פרטי",
      prompt: "מעקב פרטי",
      allowedSources: ["calendar"],
      enabled: true,
    });

    const cross = await promoteRoutineConfirm(
      {db, userId: "u2", nowMs: () => NOW_MS},
      "rt_secret",
      VALID_DRAFT
    );
    expect(cross.ok).toBe(false);
    if (!cross.ok) expect(cross.status).toBe(404);
  });
});
