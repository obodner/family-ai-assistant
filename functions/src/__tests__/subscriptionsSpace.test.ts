import {Firestore, Timestamp} from "firebase-admin/firestore";
import {beforeEach, describe, expect, it, vi} from "vitest";

vi.mock("firebase-functions/logger", () => ({
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

import {
  deliverDedupedAlerts,
  ensureDefaultSubscriptionsSpace,
  evaluateSubscriptionAlerts,
  groupAndSortReceipts,
  meetsCurrencyThreshold,
  processSubscriptionSyncJob,
  redactSensitiveText,
  SUBSCRIPTIONS_SPACE_ID,
} from "../handlers/subscriptionsSpace.js";
import {deleteSpace, listRecords} from "../handlers/spaces.js";
import {SpaceRecordDoc} from "../types/schema.js";

const NOW_MS = Date.UTC(2026, 11, 26, 10, 0, 0);

/**
 * Minimal in-memory Firestore mock for Phase 2 tests.
 * @return {object} Mock Firestore instance and backing store.
 */
function createInMemoryDb() {
  const store = new Map<string, Record<string, unknown>>();
  let seq = 1;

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
      async add(data: Record<string, unknown>) {
        const id = `doc_${seq++}`;
        const p = `${prefix}/${id}`;
        store.set(p, structuredClone(data));
        return makeDocRef(p);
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
    batch() {
      const ops: Array<() => Promise<void>> = [];
      return {
        delete: (ref: ReturnType<typeof makeDocRef>) => {
          ops.push(() => ref.delete());
        },
        update: (
          ref: ReturnType<typeof makeDocRef>,
          patch: Record<string, unknown>
        ) => {
          ops.push(() => ref.update(patch));
        },
        async commit() {
          for (const op of ops) await op();
        },
      };
    },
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

/**
 * Helper building a minimal SpaceRecordDoc for alert unit tests.
 * @param {Partial<SpaceRecordDoc>} over Overrides.
 * @return {SpaceRecordDoc} Record.
 */
function makeRec(over: Partial<SpaceRecordDoc>): SpaceRecordDoc {
  const now = Timestamp.fromMillis(NOW_MS);
  return {
    id: over.id ?? "rec_1",
    name: over.name ?? "Service",
    unknownNote: null,
    seedKey: "service::default",
    status: over.status ?? "active",
    fields: over.fields ?? {},
    createdSource: "gmail",
    userEditedFields: [],
    isNew: false,
    priceChanged: false,
    detectedAmount: null,
    detectedCurrency: null,
    dismissedAmount: null,
    dismissedCurrency: null,
    chargedAfterCancel: false,
    cancellationDetected: false,
    lastSourceMessageId: null,
    lastSourceSender: "billing@example.com",
    lastUpdatedAt: now,
    createdAt: now,
    ...over,
  };
}

describe("Subscriptions Phase 2 — Rules, Alerts & Redaction", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("redacts URLs, cards, IDs, phones, and OTP codes in code", () => {
    const raw =
      "Visit https://evil.test card 4532 1234 5678 9012 " +
      "phone 052-1234567 id 123456789 OTP: 482913";
    const clean = redactSensitiveText(raw);
    expect(clean).not.toContain("evil.test");
    expect(clean).not.toContain("4532");
    expect(clean).not.toContain("052-1234567");
    expect(clean).not.toContain("123456789");
    expect(clean).not.toContain("482913");
  });

  it("enforces exact currency thresholds with no FX conversion", () => {
    expect(meetsCurrencyThreshold(100, "ILS")).toBe(true);
    expect(meetsCurrencyThreshold(99, "ILS")).toBe(false);
    expect(meetsCurrencyThreshold(25, "USD")).toBe(true);
    expect(meetsCurrencyThreshold(24, "USD")).toBe(false);
    expect(meetsCurrencyThreshold(25, "EUR")).toBe(true);
    expect(meetsCurrencyThreshold(24, "EUR")).toBe(false);
    expect(meetsCurrencyThreshold(1, "OTHER")).toBe(true);
  });

  it("groups receipts chronologically and skips refunds/failed", () => {
    const ordered = groupAndSortReceipts([
      {
        vendor: "Netflix",
        eventKind: "charge",
        amount: 60,
        currency: "ILS",
        receiptDate: "2026-12-01",
      },
      {
        vendor: "Netflix",
        eventKind: "refund",
        amount: 60,
        currency: "ILS",
        receiptDate: "2026-12-02",
      },
      {
        vendor: "Netflix",
        eventKind: "charge",
        amount: 50,
        currency: "ILS",
        receiptDate: "2026-01-01",
      },
    ]);
    expect(ordered).toHaveLength(2);
    expect(ordered[0].amount).toBe(50);
    expect(ordered[1].amount).toBe(60);
  });

  it("keeps monthly renewals silent and alerts on approved events", () => {
    const records = [
      // Monthly ₪150 -> SILENT
      makeRec({
        id: "r_monthly",
        name: "BigMonthly",
        fields: {
          amount: 150,
          currency: "ILS",
          cadence: "monthly",
          nextRenewalDate: "2027-01-02",
        },
      }),
      // Yearly ₪100 within 14d -> ALERT
      makeRec({
        id: "r_yearly",
        name: "YearlyPro",
        fields: {
          amount: 100,
          currency: "ILS",
          cadence: "yearly",
          nextRenewalDate: "2027-01-05",
        },
      }),
      // Small price increase -> ALERT
      makeRec({
        id: "r_hike",
        name: "SmallHike",
        priceChanged: true,
        detectedAmount: 12,
        detectedCurrency: "ILS",
        fields: {amount: 10, currency: "ILS", cadence: "monthly"},
      }),
      // Charge after cancel -> ALERT
      makeRec({
        id: "r_after",
        name: "ZombieSub",
        status: "cancelled",
        chargedAfterCancel: true,
        fields: {
          amount: 30,
          currency: "ILS",
          lastReceiptDate: "2026-12-20",
        },
      }),
      // Cancellation detected -> ALERT
      makeRec({
        id: "r_cancel",
        name: "LeavingSub",
        status: "active",
        cancellationDetected: true,
        fields: {lastReceiptDate: "2026-12-21"},
      }),
      // Trial ending soon -> ALERT
      makeRec({
        id: "r_trial",
        name: "TrialApp",
        fields: {
          amount: 40,
          currency: "ILS",
          freeTrialEndDate: "2027-01-03",
        },
      }),
    ];

    const alerts = evaluateSubscriptionAlerts(records, NOW_MS);
    const types = alerts.map((a) => `${a.recordId}:${a.alertType}`);
    expect(types).not.toContain("r_monthly:yearly_renewal_upcoming");
    expect(types).toContain("r_yearly:yearly_renewal_upcoming");
    expect(types).toContain("r_hike:price_increase");
    expect(types).toContain("r_after:charged_after_cancel");
    expect(types).toContain("r_cancel:cancellation_detected");
    expect(types).toContain("r_trial:trial_ending_soon");
  });
});

describe("Subscriptions Phase 2 — Sync, Tombstone, Expiry & Dedupe", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("dedupes alerts across runs and respects tombstones", async () => {
    const {db} = createInMemoryDb();
    const ctx = {db, userId: "u1", nowMs: () => NOW_MS};

    await ensureDefaultSubscriptionsSpace(ctx);
    expect((await listRecords(ctx, SUBSCRIPTIONS_SPACE_ID)).ok).toBe(true);

    // Deleting sets tombstone so lazy ensure will NOT recreate it
    await deleteSpace(ctx, SUBSCRIPTIONS_SPACE_ID, {confirm: true});
    await ensureDefaultSubscriptionsSpace(ctx);
    expect((await listRecords(ctx, SUBSCRIPTIONS_SPACE_ID)).ok).toBe(false);

    const pushes: string[] = [];
    const candidates = [
      {
        recordId: "r1",
        alertType: "yearly_renewal_upcoming" as const,
        dedupeKey: "r1::yearly::2027-01-05",
        titleHe: "חידוש שנתי",
        bodyHe: "₪120 ב־2027-01-05",
      },
    ];
    const first = await deliverDedupedAlerts(
      {db, sendWebPush: async (_s, p) => void pushes.push(p)},
      "u1",
      candidates,
      NOW_MS
    );
    const second = await deliverDedupedAlerts(
      {db, sendWebPush: async (_s, p) => void pushes.push(p)},
      "u1",
      candidates,
      NOW_MS
    );
    expect(first).toBe(1);
    expect(second).toBe(0);
  });

  it("detects 7-day OAuth expiry and avoids advancing watermark", async () => {
    const {db, store} = createInMemoryDb();
    const ctx = {db, userId: "u1", nowMs: () => NOW_MS};
    await ensureDefaultSubscriptionsSpace(ctx);

    await processSubscriptionSyncJob(
      {
        db,
        projectId: "proj",
        clientId: "cid",
        clientSecret: "csec",
        nowMs: () => NOW_MS,
        getAccessToken: async () => {
          throw new Error("invalid_grant");
        },
      },
      {userId: "u1", jobId: "j_exp", mode: "incremental"}
    );

    const space = store.get(`users/u1/spaces/${SUBSCRIPTIONS_SPACE_ID}`);
    const errObj = space?.lastSyncError as {code?: string} | undefined;
    expect(errObj?.code).toBe("gmail_reconnect_required");
    expect(space?.lastSuccessfulSyncAt).toBeNull();
    expect(store.get("spaces_scan_jobs/j_exp")?.status).toBe("auth_expired");
    // Connectors secret flag must stay in sync
    expect(
      store.get("users/u1/secrets/google_oauth")?.needsReconnect
    ).toBe(true);
  });

  it("stops partially on 429 without advancing watermark", async () => {
    const {db, store} = createInMemoryDb();
    const ctx = {db, userId: "u1", nowMs: () => NOW_MS};
    await ensureDefaultSubscriptionsSpace(ctx);

    const mockFetch = vi.fn().mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({}),
    });

    await processSubscriptionSyncJob(
      {
        db,
        projectId: "proj",
        clientId: "cid",
        clientSecret: "csec",
        nowMs: () => NOW_MS,
        getAccessToken: async () => "fake-token",
        fetchImpl: mockFetch as unknown as typeof fetch,
      },
      {userId: "u1", jobId: "j_429", mode: "initial_year"}
    );

    const space = store.get(`users/u1/spaces/${SUBSCRIPTIONS_SPACE_ID}`);
    expect(space?.lastSuccessfulSyncAt).toBeNull();
    expect(store.get("spaces_scan_jobs/j_429")?.status).toBe(
      "partial_rate_limited"
    );
    // Must not retry in the same run
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });
});
