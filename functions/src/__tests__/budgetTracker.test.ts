import {describe, it, expect} from "vitest";
import {Firestore} from "firebase-admin/firestore";
import {
  BudgetAlertEvent,
  formatMonthKey,
  recordMonthlyUsageAndCheckAlerts,
} from "../utils/budgetTracker.js";

interface MockDb {
  db: Firestore;
  store: Map<string, Record<string, unknown>>;
}

/**
 * Minimal in-memory Firestore mock supporting set(merge), get, create, update.
 * @return {MockDb} Mock Firestore and backing store map.
 */
function createMockDb(): MockDb {
  const store = new Map<string, Record<string, unknown>>();

  const applyFieldValues = (
    existing: Record<string, unknown>,
    patch: Record<string, unknown>
  ): Record<string, unknown> => {
    const next = {...existing};
    for (const [k, v] of Object.entries(patch)) {
      if (
        v &&
        typeof v === "object" &&
        "operand" in (v as Record<string, unknown>)
      ) {
        const op = Number((v as {operand: number}).operand) || 0;
        next[k] = (Number(next[k]) || 0) + op;
      } else {
        next[k] = v;
      }
    }
    return next;
  };

  const makeDocRef = (path: string): Record<string, unknown> => ({
    path,
    collection: (sub: string) => makeCollRef(`${path}/${sub}`),
    set: async (data: Record<string, unknown>, opts?: {merge?: boolean}) => {
      const prev = opts?.merge ? store.get(path) ?? {} : {};
      store.set(path, applyFieldValues(prev, data));
    },
    get: async () => {
      const data = store.get(path);
      return {
        exists: data !== undefined,
        data: () => data,
      };
    },
    create: async (data: Record<string, unknown>) => {
      if (store.has(path)) {
        const err = new Error("ALREADY_EXISTS") as Error & {code: number};
        err.code = 6;
        throw err;
      }
      store.set(path, {...data});
    },
    update: async (patch: Record<string, unknown>) => {
      const prev = store.get(path) ?? {};
      store.set(path, {...prev, ...patch});
    },
  });

  const makeCollRef = (prefix: string): Record<string, unknown> => ({
    doc: (id: string) => makeDocRef(`${prefix}/${id}`),
  });

  const db = {
    collection: (name: string) => makeCollRef(name),
  } as unknown as Firestore;

  return {db, store};
}

describe("budgetTracker", () => {
  it("formats UTC YYYY-MM month keys", () => {
    const ms = Date.UTC(2026, 11, 14, 23, 59, 0);
    expect(formatMonthKey(ms)).toBe("2026-12");
  });

  it("accumulates monthly NIS & sends deduped soft-cap alerts", async () => {
    const {db, store} = createMockDb();
    const alerts: Array<{adminUserId: string; alert: BudgetAlertEvent}> = [];
    const nowMs = () => Date.UTC(2026, 11, 14, 12, 0, 0);

    // 1M output tokens on gemini-2.5-pro = $10 * 3.7 = 37 NIS
    // Let's use 90,000 output tokens on gemini-2.5-pro = $0.90 * 3.7 = 3.33 NIS
    // That crosses 75% of 4 NIS (3.0 NIS) for user, below 75% of 25 NIS.
    await recordMonthlyUsageAndCheckAlerts(
      db,
      {
        userId: "user-1",
        model: "gemini-2.5-pro",
        usage: {
          inputTokens: 0,
          outputTokens: 90_000,
          cachedTokens: 0,
          totalTokens: 90_000,
        },
      },
      {
        overallMonthlyBudgetNis: 25,
        perUserMonthlySoftCapNis: 4,
        adminUserIds: ["admin-1"],
        nowMs,
        sendBudgetAlert: async (adminUserId, alert) => {
          alerts.push({adminUserId, alert});
        },
      }
    );

    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({
      adminUserId: "admin-1",
      alert: {
        scope: "user",
        month: "2026-12",
        thresholdPct: 75,
        budgetNis: 4,
        targetUserId: "user-1",
      },
    });
    expect(
      store.get("admin_alerts/2026-12_user_user-1_75")?.deliveryStatus
    ).toBe("sent");

    // Second call adds 0.185 NIS (total 3.515 NIS): still in 75% band (< 90%).
    // Must NOT re-send the 75% alert.
    await recordMonthlyUsageAndCheckAlerts(
      db,
      {
        userId: "user-1",
        model: "gemini-2.5-pro",
        usage: {
          inputTokens: 0,
          outputTokens: 5_000,
          cachedTokens: 0,
          totalTokens: 5_000,
        },
      },
      {
        overallMonthlyBudgetNis: 25,
        perUserMonthlySoftCapNis: 4,
        adminUserIds: ["admin-1"],
        nowMs,
        sendBudgetAlert: async (adminUserId, alert) => {
          alerts.push({adminUserId, alert});
        },
      }
    );

    expect(alerts).toHaveLength(1);
    const userDoc = store.get("admin_usage_monthly/2026-12/users/user-1");
    expect(userDoc?.turnCount).toBe(2);
    expect(userDoc?.totalTokens).toBe(95_000);
  });

  it("fails open when alert delivery or Firestore throws", async () => {
    const badDb = {
      collection: () => {
        throw new Error("FIRESTORE_DOWN");
      },
    } as unknown as Firestore;

    await expect(
      recordMonthlyUsageAndCheckAlerts(badDb, {
        userId: "user-1",
        model: "gemini-3.8-flash",
        usage: {
          inputTokens: 100,
          outputTokens: 50,
          cachedTokens: 0,
          totalTokens: 150,
        },
      })
    ).resolves.toBeUndefined();
  });
});
