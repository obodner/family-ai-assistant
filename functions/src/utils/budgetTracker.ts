import {FieldValue, Firestore, Timestamp} from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import {logAction} from "./auditLog.js";
import {estimateCostNis, TokenUsage} from "./costCalculator.js";
import {sanitizeError} from "./sanitize.js";

export const DEFAULT_OVERALL_MONTHLY_BUDGET_NIS = 25;
export const DEFAULT_PER_USER_MONTHLY_SOFT_CAP_NIS = 4;
export const DEFAULT_ALERT_THRESHOLDS = [0.75, 0.9, 1.0];
export const DEFAULT_BUDGET_TEMPLATE_NAME = "budget_soft_alert_v1";

export interface BudgetAlertEvent {
  scope: "overall" | "user";
  month: string;
  thresholdPct: number;
  currentSpendNis: number;
  budgetNis: number;
  targetUserId?: string;
}

export interface BudgetTrackerDeps {
  overallMonthlyBudgetNis?: number;
  perUserMonthlySoftCapNis?: number;
  adminUserIds?: string[];
  nowMs?: () => number;
  sendBudgetAlert?: (
    adminUserId: string,
    alert: BudgetAlertEvent
  ) => Promise<void>;
}

/**
 * Formats an epoch timestamp (ms) into UTC YYYY-MM month key.
 *
 * @param {number} nowMs Epoch milliseconds.
 * @return {string} Month key like "2026-12".
 */
export function formatMonthKey(nowMs: number): string {
  const d = new Date(nowMs);
  const year = d.getUTCFullYear();
  const month = String(d.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

/**
 * Resolves a positive numeric config value from override, env, or fallback.
 *
 * @param {number | undefined} override Explicit override value.
 * @param {string} envKey Environment variable name.
 * @param {number} fallback Default value.
 * @return {number} Positive number.
 */
function resolvePositiveNumber(
  override: number | undefined,
  envKey: string,
  fallback: number
): number {
  if (
    typeof override === "number" &&
    Number.isFinite(override) &&
    override > 0
  ) {
    return override;
  }
  const fromEnv = Number(process.env[envKey]);
  if (Number.isFinite(fromEnv) && fromEnv > 0) {
    return fromEnv;
  }
  return fallback;
}

/**
 * Resolves configured operator userIds for budget alerts.
 *
 * @param {string[] | undefined} override Explicit admin userIds override.
 * @return {string[]} Non-empty array of admin userIds.
 */
function resolveAdminUserIds(override?: string[]): string[] {
  if (override) return override.filter(Boolean);
  const raw = process.env.ADMIN_USER_IDS || "";
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Sends a WhatsApp Utility template alert to an admin user via Meta Graph API.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} adminUserId Operator userId in users/{userId}.
 * @param {BudgetAlertEvent} alert Alert details.
 * @return {Promise<boolean>} True if delivered, false if skipped.
 */
async function sendWhatsAppBudgetTemplate(
  db: Firestore,
  adminUserId: string,
  alert: BudgetAlertEvent
): Promise<boolean> {
  const phoneNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  const accessToken = process.env.WHATSAPP_ACCESS_TOKEN;
  if (!phoneNumberId || !accessToken) {
    return false;
  }

  const userSnap = await db.collection("users").doc(adminUserId).get();
  const phoneE164 = (userSnap.data() as {phoneE164?: string} | undefined)
    ?.phoneE164;
  if (!phoneE164) {
    return false;
  }

  const templateName =
    process.env.WHATSAPP_BUDGET_TEMPLATE_NAME || DEFAULT_BUDGET_TEMPLATE_NAME;
  const langCode = process.env.WHATSAPP_BUDGET_TEMPLATE_LANG || "en";
  const scopeLabel =
    alert.scope === "overall" ?
      `Overall (${alert.month})` :
      `User ${alert.targetUserId?.slice(-6) ?? "unknown"} (${alert.month})`;

  const resp = await fetch(
    `https://graph.facebook.com/v21.0/${phoneNumberId}/messages`,
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to: phoneE164.replace(/^\+/, ""),
        type: "template",
        template: {
          name: templateName,
          language: {code: langCode},
          components: [
            {
              type: "body",
              parameters: [
                {type: "text", text: scopeLabel},
                {type: "text", text: alert.currentSpendNis.toFixed(2)},
                {type: "text", text: alert.budgetNis.toFixed(2)},
                {type: "text", text: `${alert.thresholdPct}%`},
              ],
            },
          ],
        },
      }),
    }
  );
  if (!resp.ok) {
    throw new Error(`WHATSAPP_TEMPLATE_HTTP_${resp.status}`);
  }
  return true;
}

/**
 * Evaluates and dispatches deduped soft-budget alerts for a scope.
 *
 * @param {Firestore} db Firestore instance.
 * @param {Omit<BudgetAlertEvent, "thresholdPct">} alertBase Alert base data.
 * @param {string[]} adminUserIds Operator userIds.
 * @param {number} nowMs Current epoch milliseconds.
 * @param {BudgetTrackerDeps} [deps] Optional dependency overrides.
 * @return {Promise<void>}
 */
async function evaluateScopeThresholds(
  db: Firestore,
  alertBase: Omit<BudgetAlertEvent, "thresholdPct">,
  adminUserIds: string[],
  nowMs: number,
  deps?: BudgetTrackerDeps
): Promise<void> {
  const safeTarget =
    alertBase.scope === "user" && alertBase.targetUserId ?
      alertBase.targetUserId.replace(/[^a-zA-Z0-9_-]/g, "_") :
      "global";

  for (const ratio of DEFAULT_ALERT_THRESHOLDS) {
    if (alertBase.currentSpendNis < alertBase.budgetNis * ratio) {
      continue;
    }
    const thresholdPct = Math.round(ratio * 100);
    const alertId =
      `${alertBase.month}_${alertBase.scope}_${safeTarget}_${thresholdPct}`;
    const alertRef = db.collection("admin_alerts").doc(alertId);

    let created = false;
    try {
      await alertRef.create({
        scope: alertBase.scope,
        ...(alertBase.targetUserId ?
          {userId: alertBase.targetUserId} :
          {}),
        month: alertBase.month,
        thresholdPct,
        currentSpendNis:
          Math.round(alertBase.currentSpendNis * 1_000_000) / 1_000_000,
        budgetNis: alertBase.budgetNis,
        triggeredAt: Timestamp.fromMillis(nowMs),
        deliveryStatus: "pending",
      });
      created = true;
    } catch (err) {
      const code = (err as {code?: unknown}).code;
      // ALREADY_EXISTS (gRPC 6) means this threshold was already alerted.
      if (code === 6 || code === "already-exists") {
        continue;
      }
      throw err;
    }

    if (!created) continue;

    const alertEvent: BudgetAlertEvent = {
      ...alertBase,
      thresholdPct,
    };

    logAction(
      "budget.threshold_crossed",
      {
        ...(alertBase.targetUserId ? {userId: alertBase.targetUserId} : {}),
        reason: `${alertBase.scope}_${thresholdPct}pct`,
        estimatedCostNis:
          Math.round(alertBase.currentSpendNis * 1_000_000) / 1_000_000,
      },
      "warn"
    );

    let deliveryStatus: "sent" | "failed" | "skipped" = "skipped";
    if (adminUserIds.length > 0) {
      try {
        let anySent = false;
        for (const adminId of adminUserIds) {
          if (deps?.sendBudgetAlert) {
            await deps.sendBudgetAlert(adminId, alertEvent);
            anySent = true;
          } else {
            const sent = await sendWhatsAppBudgetTemplate(
              db,
              adminId,
              alertEvent
            );
            if (sent) anySent = true;
          }
        }
        deliveryStatus = anySent ? "sent" : "skipped";
      } catch (sendErr) {
        deliveryStatus = "failed";
        logger.warn("Budget WhatsApp alert failed", sanitizeError(sendErr));
      }
    }

    await alertRef.update({deliveryStatus}).catch(() => undefined);
  }
}

/**
 * Atomically records monthly NIS spend and token usage for overall & per-user
 * tracking, and dispatches deduped WhatsApp soft-cap alerts when thresholds
 * are crossed. Always fail-open so user turns are never blocked.
 *
 * @param {Firestore} db Firestore instance.
 * @param {object} input Usage event parameters.
 * @param {BudgetTrackerDeps} [deps] Optional dependency overrides.
 * @return {Promise<void>}
 */
export async function recordMonthlyUsageAndCheckAlerts(
  db: Firestore,
  input: {
    userId: string;
    model: string;
    usage: TokenUsage | undefined;
  },
  deps?: BudgetTrackerDeps
): Promise<void> {
  if (!input.usage) return;
  const costNis = estimateCostNis(input.model, input.usage);
  if (costNis <= 0 && input.usage.totalTokens <= 0) return;

  try {
    const nowMs = deps?.nowMs ? deps.nowMs() : Date.now();
    const month = formatMonthKey(nowMs);
    const nowTs = Timestamp.fromMillis(nowMs);

    const overallRef = db.collection("admin_usage_monthly").doc(month);
    const userRef = overallRef.collection("users").doc(input.userId);

    await Promise.all([
      overallRef.set(
        {
          month,
          estimatedCostNis: FieldValue.increment(costNis),
          totalTokens: FieldValue.increment(input.usage.totalTokens),
          turnCount: FieldValue.increment(1),
          updatedAt: nowTs,
        },
        {merge: true}
      ),
      userRef.set(
        {
          userId: input.userId,
          month,
          estimatedCostNis: FieldValue.increment(costNis),
          totalTokens: FieldValue.increment(input.usage.totalTokens),
          turnCount: FieldValue.increment(1),
          updatedAt: nowTs,
        },
        {merge: true}
      ),
    ]);

    const [overallSnap, userSnap] = await Promise.all([
      overallRef.get(),
      userRef.get(),
    ]);

    const overallSpend =
      Number(
        (overallSnap.data() as {estimatedCostNis?: number} | undefined)
          ?.estimatedCostNis
      ) || 0;
    const userSpend =
      Number(
        (userSnap.data() as {estimatedCostNis?: number} | undefined)
          ?.estimatedCostNis
      ) || 0;

    const overallBudgetNis = resolvePositiveNumber(
      deps?.overallMonthlyBudgetNis,
      "OVERALL_MONTHLY_BUDGET_NIS",
      DEFAULT_OVERALL_MONTHLY_BUDGET_NIS
    );
    const perUserCapNis = resolvePositiveNumber(
      deps?.perUserMonthlySoftCapNis,
      "PER_USER_MONTHLY_SOFT_CAP_NIS",
      DEFAULT_PER_USER_MONTHLY_SOFT_CAP_NIS
    );
    const adminUserIds = resolveAdminUserIds(deps?.adminUserIds);

    await Promise.all([
      evaluateScopeThresholds(
        db,
        {
          scope: "overall",
          month,
          currentSpendNis: overallSpend,
          budgetNis: overallBudgetNis,
        },
        adminUserIds,
        nowMs,
        deps
      ),
      evaluateScopeThresholds(
        db,
        {
          scope: "user",
          month,
          currentSpendNis: userSpend,
          budgetNis: perUserCapNis,
          targetUserId: input.userId,
        },
        adminUserIds,
        nowMs,
        deps
      ),
    ]);
  } catch (err) {
    logger.warn("recordMonthlyUsageAndCheckAlerts failed", sanitizeError(err));
  }
}
