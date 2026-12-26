import {Firestore, Timestamp} from "firebase-admin/firestore";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  acknowledgeNew,
  addRecord,
  buildSeedKey,
  createSpace,
  deleteSpace,
  hasSpaceTombstone,
  listRecords,
  listSpaces,
  normalizeEntityName,
  resolvePriceChange,
  setRecordStatus,
  setSpacePaused,
  updateRecord,
  updateSpace,
  upsertRecord,
} from "../handlers/spaces.js";
import {
  CreateSpaceRequest,
  CreateSpaceRequestSchema,
} from "../types/schema.js";

const NOW_MS = Date.UTC(2026, 11, 26, 12, 0, 0);

/**
 * Minimal in-memory Firestore mock supporting subcollections, queries,
 * batch writes, and transactions for Spaces unit/IDOR tests.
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
      if (!store.has(path)) throw new Error(`Document not found: ${path}`);
      store.set(path, {...store.get(path)!, ...structuredClone(patch)});
    },
    async delete() {
      store.delete(path);
    },
  });

  const makeColRef = (prefix: string) => {
    const filters: Array<{field: string; op: string; value: unknown}> = [];
    const runGet = async () => {
      const docs = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(`${prefix}/`)) continue;
        const rest = k.slice(prefix.length + 1);
        if (rest.includes("/")) continue;
        const matches = filters.every((f) => {
          if (f.op === "array-contains") {
            return Array.isArray(v[f.field]) &&
              (v[f.field] as unknown[]).includes(f.value);
          }
          if (f.op === "==") return v[f.field] === f.value;
          return true;
        });
        if (matches) {
          docs.push({
            id: rest,
            exists: true,
            data: () => structuredClone(v),
            ref: makeDocRef(k),
          });
        }
      }
      return {docs};
    };
    const q = {
      where(field: string, op: string, value: unknown) {
        filters.push({field, op, value});
        return q;
      },
      get: runGet,
    };
    return q;
  };

  const db = {
    doc: (path: string) => makeDocRef(path),
    collection: (prefix: string) => makeColRef(prefix),
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        update: (
          ref: ReturnType<typeof makeDocRef>,
          patch: Record<string, unknown>
        ) => {
          ops.push(() => ref.update(patch));
        },
        delete: (ref: ReturnType<typeof makeDocRef>) => {
          ops.push(() => ref.delete());
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
    async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        get: async (target: {get: () => Promise<unknown>}) => target.get(),
        set: (
          ref: ReturnType<typeof makeDocRef>,
          data: Record<string, unknown>
        ) => {
          store.set(ref.path, structuredClone(data));
        },
        update: (
          ref: ReturnType<typeof makeDocRef>,
          patch: Record<string, unknown>
        ) => {
          if (!store.has(ref.path)) {
            throw new Error(`Document not found: ${ref.path}`);
          }
          store.set(ref.path, {
            ...store.get(ref.path)!,
            ...structuredClone(patch),
          });
        },
      };
      return fn(tx);
    },
  };

  return {db: db as unknown as Firestore, store};
}

const SUBSCRIPTIONS_INPUT: CreateSpaceRequest = {
  reservedId: "subscriptions",
  title: "מעקב מינויים",
  description: "מעקב חי אחר מינויים",
  icon: "💳",
  scope: "private",
  syncPipelineId: "gmail_subscriptions",
  noHardDelete: true,
  fields: [
    {key: "amount", label: "סכום", type: "currency", role: "primaryAmount"},
    {
      key: "currency",
      label: "מטבע",
      type: "select",
      role: "currency",
      options: [
        {value: "ILS", label: "₪"},
        {value: "USD", label: "$"},
        {value: "EUR", label: "€"},
        {value: "OTHER", label: "אחר"},
      ],
    },
    {
      key: "cadence",
      label: "תדירות",
      type: "select",
      role: "cadence",
      options: [
        {value: "monthly", label: "חודשי"},
        {value: "yearly", label: "שנתי"},
        {value: "weekly", label: "שבועי"},
        {value: "usage-based", label: "לפי שימוש"},
      ],
    },
    {key: "nextRenewalDate", label: "חידוש הבא", type: "date", role: "dueDate"},
    {
      key: "lastReceiptDate",
      label: "קבלה אחרונה",
      type: "date",
      role: "receiptDate",
    },
  ],
  statuses: [
    {key: "active", label: "פעיל", color: "green", isDefaultManual: true},
    {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
    {key: "keep_as_is", label: "להשאיר", color: "blue"},
    {key: "cancelled", label: "בוטל", color: "gray", isArchived: true},
  ],
  summaryConfig: {
    mode: "sum_by_role",
    amountFieldKey: "amount",
    currencyFieldKey: "currency",
    cadenceFieldKey: "cadence",
    includedStatuses: ["active", "keep_as_is"],
    includedCadence: "monthly",
    primaryCurrency: "ILS",
    primaryLabelHe: "סה״כ חודשי ידוע",
    excludedBuckets: [
      {key: "review", labelHe: "בבחינה"},
      {key: "yearly", labelHe: "שנתיים"},
      {key: "weekly", labelHe: "שבועיים"},
      {key: "foreign_currency", labelHe: "במט״ח"},
      {key: "usage_based", labelHe: "לפי שימוש"},
    ],
  },
  sections: [
    {
      id: "decisions",
      titleHe: "החלטות קרובות",
      statuses: ["check"],
      includeFlagged: true,
      excludeIdsFromPreviousSections: true,
      sortOrder: "date_asc",
      nullDateOrder: "last",
      maxItems: 10,
    },
  ],
};

describe("Spaces Phase 1 — Schema, Normalization & Isolation", () => {
  let db: Firestore;
  let store: Map<string, Record<string, unknown>>;

  beforeEach(() => {
    const mock = createInMemoryDb();
    db = mock.db;
    store = mock.store;
  });

  it("validates SpaceMetaSchema and rejects reserved field keys", () => {
    const badFamily = CreateSpaceRequestSchema.safeParse({
      ...SUBSCRIPTIONS_INPUT,
      reservedId: undefined,
      scope: "family_shared",
    });
    expect(badFamily.success).toBe(false);

    const badField = CreateSpaceRequestSchema.safeParse({
      ...SUBSCRIPTIONS_INPUT,
      fields: [{key: "name", label: "שם", type: "text"}],
    });
    expect(badField.success).toBe(false);
  });

  it("normalizes names and separates two subs from one vendor", () => {
    expect(normalizeEntityName("NETFLIX.COM")).toBe("netflix");
    expect(normalizeEntityName("Netflix")).toBe("netflix");
    expect(normalizeEntityName("Apple Services")).toBe(
      normalizeEntityName("Apple")
    );
    const k1 = buildSeedKey("Apple", "iCloud 200GB");
    const k2 = buildSeedKey("Apple", "Apple Music");
    expect(k1).not.toBe(k2);
    expect(k1).toBe("apple::icloud 200gb");
    expect(k2).toBe("apple::apple music");
  });

  it("enforces IDOR isolation for private and family Spaces", async () => {
    const ctxA = {db, userId: "user_a", nowMs: () => NOW_MS};
    const ctxB = {db, userId: "user_b", nowMs: () => NOW_MS};

    const created = await createSpace(ctxA, SUBSCRIPTIONS_INPUT);
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // User B cannot see or mutate User A's private Space
    const bList = await listSpaces(ctxB);
    expect(bList).toHaveLength(0);
    const bRead = await listRecords(ctxB, created.space.id);
    expect(bRead.ok).toBe(false);
    const bDel = await deleteSpace(ctxB, created.space.id, {confirm: true});
    expect(bDel.ok).toBe(false);

    // Family-shared Space ACL
    store.set("families/fam_1", {memberIds: ["user_a", "user_c"]});
    const shared = await createSpace(ctxA, {
      ...SUBSCRIPTIONS_INPUT,
      reservedId: undefined,
      scope: "family_shared",
      familyId: "fam_1",
      syncPipelineId: undefined,
    });
    expect(shared.ok).toBe(true);
    if (!shared.ok) return;

    const ctxC = {db, userId: "user_c", nowMs: () => NOW_MS};
    // Member C can read, non-member B cannot
    expect((await listRecords(ctxC, shared.space.id)).ok).toBe(true);
    expect((await listRecords(ctxB, shared.space.id)).ok).toBe(false);
    // Non-creator member C cannot delete shared Space
    const cDel = await deleteSpace(ctxC, shared.space.id, {confirm: true});
    expect(cDel.ok).toBe(false);
    if (!cDel.ok) expect(cDel.status).toBe(403);
  });
});

describe("Spaces Phase 1 — upsertRecord, Flags & Lifecycle", () => {
  let db: Firestore;
  let store: Map<string, Record<string, unknown>>;
  let ctx: {db: Firestore; userId: string; nowMs: () => number};

  beforeEach(async () => {
    const mock = createInMemoryDb();
    db = mock.db;
    store = mock.store;
    ctx = {db, userId: "user_a", nowMs: () => NOW_MS};
    await createSpace(ctx, SUBSCRIPTIONS_INPUT);
  });

  it("handles created, status preservation & userEditedFields", async () => {
    const r1 = await upsertRecord(ctx, "subscriptions", {
      name: "Netflix",
      seedKey: "netflix::default",
      source: "gmail",
      eventKind: "charge",
      fields: {
        amount: 55,
        currency: "ILS",
        cadence: "monthly",
        nextRenewalDate: "2027-01-15",
        lastReceiptDate: "2026-12-15",
      },
    });
    expect(r1.outcome).toBe("created");
    expect(r1.recordId).toBeTruthy();

    // acknowledgeNew clears only isNew
    await acknowledgeNew(ctx, "subscriptions", r1.recordId!, "new");
    let list = await listRecords(ctx, "subscriptions");
    expect(list.ok && list.records[0].isNew).toBe(false);
    expect(list.ok && list.records[0].status).toBe("check");

    // setRecordStatus persists status & clears isNew
    await setRecordStatus(ctx, "subscriptions", r1.recordId!, "keep_as_is");
    // Manual note edit does NOT lose createdSource='gmail'
    await updateRecord(ctx, "subscriptions", r1.recordId!, {
      unknownNote: "שולם בכרטיס משותף",
    });

    // External update preserves status & edited note
    const r2 = await upsertRecord(ctx, "subscriptions", {
      name: "Netflix",
      seedKey: "netflix::default",
      source: "gmail",
      eventKind: "charge",
      unknownNote: "different external note",
      fields: {
        amount: 55,
        currency: "ILS",
        lastReceiptDate: "2026-12-20",
      },
    });
    expect(r2.outcome).toBe("unchanged");
    list = await listRecords(ctx, "subscriptions");
    expect(list.ok && list.records[0].status).toBe("keep_as_is");
    expect(list.ok && list.records[0].createdSource).toBe("gmail");
    expect(list.ok && list.records[0].unknownNote).toBe("שולם בכרטיס משותף");
  });

  it("detects currency changes and honors resolvePriceChange", async () => {
    const r1 = await upsertRecord(ctx, "subscriptions", {
      name: "CloudTool",
      seedKey: "cloudtool::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 10, currency: "ILS", lastReceiptDate: "2026-12-01"},
    });
    expect(r1.outcome).toBe("created");

    // Same number, different currency MUST flag priceChanged
    const r2 = await upsertRecord(ctx, "subscriptions", {
      name: "CloudTool",
      seedKey: "cloudtool::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 10, currency: "USD", lastReceiptDate: "2026-12-10"},
    });
    expect(r2.outcome).toBe("priceChanged");

    // Keep stored amount/currency
    await resolvePriceChange(ctx, "subscriptions", r1.recordId!, "keep");

    // Next run with same 10 USD must NOT re-flag
    const r3 = await upsertRecord(ctx, "subscriptions", {
      name: "CloudTool",
      seedKey: "cloudtool::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 10, currency: "USD", lastReceiptDate: "2026-12-15"},
    });
    expect(r3.outcome).toBe("unchanged");

    // Different amount flags again; accept updates stored amount & currency
    const r4 = await upsertRecord(ctx, "subscriptions", {
      name: "CloudTool",
      seedKey: "cloudtool::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 15, currency: "USD", lastReceiptDate: "2026-12-20"},
    });
    expect(r4.outcome).toBe("priceChanged");
    const resolved = await resolvePriceChange(
      ctx,
      "subscriptions",
      r1.recordId!,
      "accept"
    );
    expect(resolved.ok && resolved.record.fields.amount).toBe(15);
    expect(resolved.ok && resolved.record.fields.currency).toBe("USD");
  });

  it("handles cancel detect, post-cancel charge, refunds & old", async () => {
    const r1 = await upsertRecord(ctx, "subscriptions", {
      name: "GymApp",
      seedKey: "gymapp::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 90, currency: "ILS", lastReceiptDate: "2026-12-10"},
    });

    // Refund & failed payment ignored
    expect(
      (await upsertRecord(ctx, "subscriptions", {
        name: "GymApp",
        seedKey: "gymapp::default",
        source: "gmail",
        eventKind: "refund",
        fields: {amount: 90, currency: "ILS", lastReceiptDate: "2026-12-11"},
      })).outcome
    ).toBe("unchanged");

    // Older receipt ignored
    expect(
      (await upsertRecord(ctx, "subscriptions", {
        name: "GymApp",
        seedKey: "gymapp::default",
        source: "gmail",
        eventKind: "charge",
        fields: {amount: 40, currency: "ILS", lastReceiptDate: "2026-11-01"},
      })).outcome
    ).toBe("unchanged");

    // Cancellation email preserves status and flags cancellationDetected
    await setRecordStatus(ctx, "subscriptions", r1.recordId!, "active");
    const cancelRes = await upsertRecord(ctx, "subscriptions", {
      name: "GymApp",
      seedKey: "gymapp::default",
      source: "gmail",
      eventKind: "cancellation",
      fields: {lastReceiptDate: "2026-12-15"},
    });
    expect(cancelRes.outcome).toBe("cancellationDetected");

    // Later charge clears cancellationDetected
    await upsertRecord(ctx, "subscriptions", {
      name: "GymApp",
      seedKey: "gymapp::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 90, currency: "ILS", lastReceiptDate: "2026-12-20"},
    });
    let list = await listRecords(ctx, "subscriptions");
    expect(list.ok && list.records[0].cancellationDetected).toBe(false);

    // Charge after user marks cancelled flags without reviving
    await setRecordStatus(ctx, "subscriptions", r1.recordId!, "cancelled");
    const afterCancel = await upsertRecord(ctx, "subscriptions", {
      name: "GymApp",
      seedKey: "gymapp::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 90, currency: "ILS", lastReceiptDate: "2026-12-25"},
    });
    expect(afterCancel.outcome).toBe("chargedAfterCancel");
    list = await listRecords(ctx, "subscriptions");
    expect(list.ok && list.records[0].status).toBe("cancelled");
    expect(list.ok && list.records[0].chargedAfterCancel).toBe(true);
  });

  it("allows newer receipt to replace a past user-edited dueDate", async () => {
    const added = await addRecord(ctx, "subscriptions", {
      name: "Spotify",
      fields: {
        amount: 20,
        currency: "ILS",
        nextRenewalDate: "2026-11-01", // past relative to NOW_MS
      },
    });
    expect(added.ok).toBe(true);

    await upsertRecord(ctx, "subscriptions", {
      name: "SPOTIFY.COM",
      seedKey: "spotify::default",
      source: "gmail",
      eventKind: "charge",
      fields: {
        amount: 20,
        currency: "ILS",
        nextRenewalDate: "2027-01-20",
        lastReceiptDate: "2026-12-20",
      },
    });

    const list = await listRecords(ctx, "subscriptions");
    expect(
      list.ok && list.records[0].fields.nextRenewalDate
    ).toBe("2027-01-20");
    expect(list.ok && list.records[0].seedKey).toBe("spotify::default");
  });

  it("blocks updateSpace removing status in use without remap", async () => {
    await addRecord(ctx, "subscriptions", {
      name: "Item 1",
      status: "keep_as_is",
    });
    const blocked = await updateSpace(ctx, "subscriptions", {
      statuses: [
        {key: "active", label: "פעיל", color: "green", isDefaultManual: true},
        {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
      ],
    });
    expect(blocked.ok).toBe(false);
    if (!blocked.ok) expect(blocked.status).toBe(409);

    const remapped = await updateSpace(ctx, "subscriptions", {
      statuses: [
        {key: "active", label: "פעיל", color: "green", isDefaultManual: true},
        {key: "check", label: "לבדיקה", color: "amber", isDefaultNew: true},
      ],
      statusRemap: {keep_as_is: "active"},
    });
    expect(remapped.ok).toBe(true);
    const list = await listRecords(ctx, "subscriptions");
    expect(list.ok && list.records[0].status).toBe("active");
  });

  it("pauses independently, deletes safely & sets tombstone", async () => {
    // Wire fake linked routine
    store.set("users/user_a/routines/r1", {
      enabled: true,
      linkedSpaceId: "subscriptions",
    });
    store.set("users/user_a/spaces/subscriptions", {
      ...store.get("users/user_a/spaces/subscriptions")!,
      linkedRoutineId: "r1",
    });

    await setSpacePaused(ctx, "subscriptions", true);
    const skipped = await upsertRecord(ctx, "subscriptions", {
      name: "ShouldSkip",
      seedKey: "shouldskip::default",
      source: "gmail",
      eventKind: "charge",
      fields: {amount: 10, currency: "ILS"},
    });
    expect(skipped.outcome).toBe("unchanged");
    // Routine enabled state stays untouched (independent of isPaused)
    expect(store.get("users/user_a/routines/r1")?.enabled).toBe(true);

    // Delete requires confirm: true
    expect(
      (await deleteSpace(ctx, "subscriptions", {confirm: false})).ok
    ).toBe(false);

    const del = await deleteSpace(ctx, "subscriptions", {
      confirm: true,
      linkedRoutineAction: "pause",
    });
    expect(del.ok).toBe(true);
    expect(store.get("users/user_a/routines/r1")?.enabled).toBe(false);
    expect(store.get("users/user_a/routines/r1")?.linkedSpaceId).toBeNull();
    expect(await hasSpaceTombstone(db, "user_a", "subscriptions")).toBe(true);

    // Explicit recreate clears tombstone
    const recreated = await createSpace(ctx, SUBSCRIPTIONS_INPUT);
    expect(recreated.ok).toBe(true);
    expect(await hasSpaceTombstone(db, "user_a", "subscriptions")).toBe(false);

    // Ensure Timestamp import is used cleanly
    expect(Timestamp.fromMillis(NOW_MS).toMillis()).toBe(NOW_MS);
  });
});
