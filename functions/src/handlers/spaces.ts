import * as crypto from "crypto";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  AcknowledgeRecordRequestSchema,
  AddSpaceRecordRequestSchema,
  CreateSpaceRequest,
  CreateSpaceRequestSchema,
  DeleteSpaceRequestSchema,
  MAX_RECORDS_PER_SPACE,
  MAX_SPACES_PER_USER,
  ResolvePriceChangeRequestSchema,
  SetRecordStatusRequestSchema,
  SetSpacePausedRequestSchema,
  SpaceFieldDef,
  SpaceFieldRole,
  SpaceFieldValue,
  SpaceIdSchema,
  SpaceMetaDoc,
  SpaceRecordDoc,
  SpaceScope,
  UpdateSpaceRecordRequestSchema,
  UpdateSpaceRequest,
  UpdateSpaceRequestSchema,
  UpsertRecordPayload,
  UpsertRecordPayloadSchema,
  UpsertRecordResult,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";

const SYNC_LOCK_TTL_MS = 2 * 60 * 1000;
const DELETE_BATCH_SIZE = 400;
const TOMBSTONES_DOC_PATH = "runtime/spaces_tombstones";

export interface SpaceContext {
  db: Firestore;
  userId: string;
  nowMs?: () => number;
}

export interface SpaceLocationOpts {
  scope?: SpaceScope;
  familyId?: string;
}

export interface SpacesApiDeps extends MagicLinkDeps {
  db: Firestore;
  nowMs?: () => number;
}

/**
 * Recursively strips undefined values before writing to Firestore.
 * @param {T} value Input value.
 * @return {T} Sanitized value without undefined properties.
 */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => stripUndefined(item)) as unknown as T;
  }
  if (value && typeof value === "object" && !(value instanceof Timestamp)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v !== undefined) {
        out[k] = stripUndefined(v);
      }
    }
    return out as T;
  }
  return value;
}

/**
 * Normalizes a vendor/service name for deduplication & matching.
 * Strips directional marks, common domain/corporate suffixes, and punctuation.
 * @param {string} raw Raw entity name.
 * @return {string} Normalized name string.
 */
export function normalizeEntityName(raw: string): string {
  return (raw || "")
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "")
    .toLowerCase()
    .trim()
    .replace(
      new RegExp(
        "\\b(co\\.il|org\\.il|com|net|org|io|app|inc|ltd|llc|" +
        "services|service|billing|subscriptions|subscription|" +
        "payments|payment)\\b\\.?",
        "gi"
      ),
      ""
    )
    .replace(/[^a-z0-9\u0590-\u05ff\s-]/g, " ")
    .replace(/\s+/g, " ")
    .replace(/-+/g, "-")
    .replace(/^[\s-]+|[\s-]+$/g, "")
    .trim();
}

/**
 * Builds a stable seedKey from vendor + optional plan/account qualifier.
 * Allows two distinct subscriptions from the same vendor to stay separate.
 * @param {string} vendor Vendor display name.
 * @param {string} qualifier Optional plan, descriptor, or account hint.
 * @return {string} Canonical seedKey (`<vendor>::<qualifier|default>`).
 */
export function buildSeedKey(
  vendor: string,
  qualifier?: string | null
): string {
  const v = normalizeEntityName(vendor) || "unknown";
  const q = qualifier ? normalizeEntityName(qualifier) : "default";
  return `${v}::${q || "default"}`;
}

/**
 * Derives a deterministic Firestore record ID from a seedKey so concurrent
 * scans and routines cannot create duplicate records.
 * @param {string} seedKey Canonical seedKey.
 * @return {string} Deterministic record ID.
 */
export function deterministicRecordId(seedKey: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(seedKey)
    .digest("hex")
    .slice(0, 20);
  return `rec_${digest}`;
}

/**
 * Generates a globally unique server-side Space ID.
 * @return {string} Unique Space ID (`sp_<16 chars>`).
 */
export function generateSpaceId(): string {
  const raw = crypto.randomBytes(10).toString("hex").slice(0, 16);
  return `sp_${raw}`;
}

/**
 * Returns the Firestore document path for a Space.
 * @param {string} ownerUserId Private user owner ID.
 * @param {string} spaceId Space ID.
 * @param {SpaceScope} scope Space scope.
 * @param {string} familyId Family ID (required if family_shared).
 * @return {string} Firestore document path.
 */
function spaceDocPath(
  ownerUserId: string,
  spaceId: string,
  scope: SpaceScope,
  familyId?: string
): string {
  if (scope === "family_shared") {
    if (!familyId) throw new Error("familyId is required for family_shared");
    return `family_shared/${familyId}/spaces/${spaceId}`;
  }
  return `users/${ownerUserId}/spaces/${spaceId}`;
}

/**
 * Returns the Firestore collection path for a Space's records.
 * @param {string} docPath Space document path.
 * @return {string} Records collection path.
 */
function recordsColPath(docPath: string): string {
  return `${docPath}/records`;
}

/**
 * Verifies that `userId` is an active member of `familyId`.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId User ID.
 * @param {string} familyId Family ID.
 * @return {Promise<boolean>} True if user is a member.
 */
async function isUserFamilyMember(
  db: Firestore,
  userId: string,
  familyId: string
): Promise<boolean> {
  const snap = await db.doc(`families/${familyId}`).get();
  if (!snap.exists) return false;
  const data = snap.data();
  const memberIds = Array.isArray(data?.memberIds) ? data.memberIds : [];
  return memberIds.includes(userId);
}

/**
 * Lists all family IDs that `userId` belongs to.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId User ID.
 * @return {Promise<string[]>} Accessible family IDs.
 */
async function listUserFamilyIds(
  db: Firestore,
  userId: string
): Promise<string[]> {
  const snap = await db
    .collection("families")
    .where("memberIds", "array-contains", userId)
    .get();
  return snap.docs.map((d) => d.id);
}

/**
 * Resolves and authorizes access to a Space document.
 * @param {SpaceContext} ctx Space execution context.
 * @param {string} spaceId Space ID.
 * @param {SpaceLocationOpts} opts Optional scope/familyId disambiguators.
 * @return {Promise<{path: string, meta: SpaceMetaDoc} | null>} Space info.
 */
export async function resolveAuthorizedSpace(
  ctx: SpaceContext,
  spaceId: string,
  opts: SpaceLocationOpts = {}
): Promise<{path: string; meta: SpaceMetaDoc} | null> {
  if (!SpaceIdSchema.safeParse(spaceId).success) {
    return null;
  }

  if (opts.scope === "family_shared") {
    if (!opts.familyId) return null;
    const ok = await isUserFamilyMember(ctx.db, ctx.userId, opts.familyId);
    if (!ok) return null;
    const path = spaceDocPath(
      ctx.userId,
      spaceId,
      "family_shared",
      opts.familyId
    );
    const snap = await ctx.db.doc(path).get();
    if (!snap.exists) return null;
    return {path, meta: snap.data() as SpaceMetaDoc};
  }

  const privatePath = spaceDocPath(ctx.userId, spaceId, "private");
  const privateSnap = await ctx.db.doc(privatePath).get();
  if (privateSnap.exists) {
    return {path: privatePath, meta: privateSnap.data() as SpaceMetaDoc};
  }

  if (opts.scope === "private") {
    return null;
  }

  // Fallback scan across user's own families for unique server-generated IDs
  const familyIds = await listUserFamilyIds(ctx.db, ctx.userId);
  for (const famId of familyIds) {
    const fPath = spaceDocPath(ctx.userId, spaceId, "family_shared", famId);
    const fSnap = await ctx.db.doc(fPath).get();
    if (fSnap.exists) {
      return {path: fPath, meta: fSnap.data() as SpaceMetaDoc};
    }
  }
  return null;
}

/**
 * Finds the first field key configured with a specific semantic role.
 * @param {SpaceMetaDoc} meta Space metadata.
 * @param {SpaceFieldRole} role Desired semantic role.
 * @return {string | undefined} Matching field key if defined.
 */
export function findFieldKeyByRole(
  meta: SpaceMetaDoc,
  role: SpaceFieldRole
): string | undefined {
  return meta.fields.find((f) => f.role === role)?.key;
}

/**
 * Returns default status key for new external records.
 * @param {SpaceMetaDoc} meta Space metadata.
 * @return {string} Status key.
 */
function getDefaultNewStatus(meta: SpaceMetaDoc): string {
  return (
    meta.statuses.find((s) => s.isDefaultNew)?.key ??
    meta.statuses[0].key
  );
}

/**
 * Returns default status key for manual UI adds.
 * @param {SpaceMetaDoc} meta Space metadata.
 * @return {string} Status key.
 */
function getDefaultManualStatus(meta: SpaceMetaDoc): string {
  return (
    meta.statuses.find((s) => s.isDefaultManual)?.key ??
    meta.statuses[0].key
  );
}

/**
 * Returns true if the status key is marked archived (e.g. `cancelled`).
 * @param {SpaceMetaDoc} meta Space metadata.
 * @param {string} statusKey Status key to check.
 * @return {boolean} True if archived.
 */
function isArchivedStatus(meta: SpaceMetaDoc, statusKey: string): boolean {
  return Boolean(meta.statuses.find((s) => s.key === statusKey)?.isArchived);
}

/**
 * Validates record field values against the Space's field definitions.
 * @param {SpaceFieldDef[]} fieldDefs Space field schema.
 * @param {Record<string, SpaceFieldValue>} input Incoming values.
 * @return {{ok: true, cleaned: Record<string, SpaceFieldValue>} |
 *           {ok: false, error: string}} Result.
 */
function validateFieldsAgainstSchema(
  fieldDefs: SpaceFieldDef[],
  input: Record<string, SpaceFieldValue>
): {ok: true; cleaned: Record<string, SpaceFieldValue>} |
   {ok: false; error: string} {
  const byKey = new Map(fieldDefs.map((f) => [f.key, f]));
  const cleaned: Record<string, SpaceFieldValue> = {};

  for (const [k, v] of Object.entries(input)) {
    const def = byKey.get(k);
    if (!def) continue;
    if (v === null) {
      cleaned[k] = null;
      continue;
    }
    switch (def.type) {
    case "number":
    case "currency":
      if (typeof v !== "number" || !Number.isFinite(v)) {
        return {ok: false, error: `Field '${k}' must be a finite number`};
      }
      cleaned[k] = v;
      break;
    case "boolean":
      if (typeof v !== "boolean") {
        return {ok: false, error: `Field '${k}' must be a boolean`};
      }
      cleaned[k] = v;
      break;
    case "date":
      if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(v)) {
        return {ok: false, error: `Field '${k}' must be an ISO date`};
      }
      cleaned[k] = v.slice(0, 10);
      break;
    case "select":
      if (typeof v !== "string") {
        return {ok: false, error: `Field '${k}' must be a string`};
      }
      if (def.options && def.options.length > 0) {
        const allowed = new Set(def.options.map((o) => o.value));
        if (!allowed.has(v)) {
          return {ok: false, error: `Invalid option for field '${k}'`};
        }
      }
      cleaned[k] = v;
      break;
    case "note":
      if (typeof v !== "string" || v.length > 500) {
        return {ok: false, error: `Field '${k}' exceeds max length (500)`};
      }
      cleaned[k] = v.trim();
      break;
    case "text":
    default:
      if (typeof v !== "string" || v.length > 200) {
        return {ok: false, error: `Field '${k}' exceeds max length (200)`};
      }
      cleaned[k] = v.trim();
      break;
    }
  }
  return {ok: true, cleaned};
}

/**
 * Recomputes cached counters on a Space doc from its current records.
 * @param {Firestore} db Firestore instance.
 * @param {string} docPath Space document path.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<void>} Resolves when updated.
 */
export async function recomputeSpaceCounters(
  db: Firestore,
  docPath: string,
  nowMs: number
): Promise<void> {
  const snap = await db.collection(recordsColPath(docPath)).get();
  let newCount = 0;
  let flagCount = 0;
  const statusCounts: Record<string, number> = {};

  for (const d of snap.docs) {
    const rec = d.data() as SpaceRecordDoc;
    if (rec.isNew) newCount += 1;
    if (
      rec.priceChanged ||
      rec.chargedAfterCancel ||
      rec.cancellationDetected
    ) {
      flagCount += 1;
    }
    statusCounts[rec.status] = (statusCounts[rec.status] || 0) + 1;
  }

  await db.doc(docPath).update({
    recordCount: snap.docs.length,
    newCount,
    flagCount,
    statusCounts,
    updatedAt: Timestamp.fromMillis(nowMs),
  });
}

/**
 * Acquires a per-Space sync lock to prevent concurrent scan/routine/delete.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner ID for lock scoping.
 * @param {string} spaceId Space ID.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<boolean>} True if lock acquired.
 */
export async function acquireSpaceSyncLock(
  db: Firestore,
  userId: string,
  spaceId: string,
  nowMs: number
): Promise<boolean> {
  const ref = db.doc(`users/${userId}/locks/space_sync_${spaceId}`);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (snap.exists) {
      const expiresAt = snap.data()?.expiresAt as Timestamp | undefined;
      if (expiresAt && expiresAt.toMillis() > nowMs) {
        return false;
      }
    }
    tx.set(ref, {
      lockedAt: Timestamp.fromMillis(nowMs),
      expiresAt: Timestamp.fromMillis(nowMs + SYNC_LOCK_TTL_MS),
    });
    return true;
  });
}

/**
 * Releases a per-Space sync lock.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Owner ID for lock scoping.
 * @param {string} spaceId Space ID.
 * @return {Promise<void>} Resolves when released.
 */
export async function releaseSpaceSyncLock(
  db: Firestore,
  userId: string,
  spaceId: string
): Promise<void> {
  await db.doc(`users/${userId}/locks/space_sync_${spaceId}`).delete();
}

/**
 * Checks whether a reserved Space ID has a deletion tombstone.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId User ID.
 * @param {string} reservedId Reserved Space ID (e.g. `subscriptions`).
 * @return {Promise<boolean>} True if tombstoned.
 */
export async function hasSpaceTombstone(
  db: Firestore,
  userId: string,
  reservedId: string
): Promise<boolean> {
  const snap = await db.doc(`users/${userId}/${TOMBSTONES_DOC_PATH}`).get();
  if (!snap.exists) return false;
  return Boolean(snap.data()?.[reservedId]);
}

/**
 * Writes or clears a deletion tombstone for a reserved Space ID.
 * @param {Firestore} db Firestore instance.
 * @param {string} userId User ID.
 * @param {string} reservedId Reserved Space ID.
 * @param {boolean} deleted True to set tombstone, false to clear.
 * @param {number} nowMs Epoch ms.
 * @return {Promise<void>} Resolves when updated.
 */
async function setSpaceTombstone(
  db: Firestore,
  userId: string,
  reservedId: string,
  deleted: boolean,
  nowMs: number
): Promise<void> {
  const ref = db.doc(`users/${userId}/${TOMBSTONES_DOC_PATH}`);
  await ref.set(
    {
      [reservedId]: deleted ? Timestamp.fromMillis(nowMs) : null,
      updatedAt: Timestamp.fromMillis(nowMs),
    },
    {merge: true}
  );
}

/**
 * Action #1: listSpaces — lists private and accessible family_shared Spaces.
 * @param {SpaceContext} ctx Context.
 * @return {Promise<SpaceMetaDoc[]>} Authorized Space metadata list.
 */
export async function listSpaces(ctx: SpaceContext): Promise<SpaceMetaDoc[]> {
  const results: SpaceMetaDoc[] = [];

  const privateSnap = await ctx.db
    .collection(`users/${ctx.userId}/spaces`)
    .get();
  for (const d of privateSnap.docs) {
    results.push(d.data() as SpaceMetaDoc);
  }

  const familyIds = await listUserFamilyIds(ctx.db, ctx.userId);
  for (const famId of familyIds) {
    const sharedSnap = await ctx.db
      .collection(`family_shared/${famId}/spaces`)
      .get();
    for (const d of sharedSnap.docs) {
      results.push(d.data() as SpaceMetaDoc);
    }
  }

  results.sort((a, b) => {
    const ta = a.createdAt?.toMillis?.() ?? 0;
    const tb = b.createdAt?.toMillis?.() ?? 0;
    return tb - ta;
  });
  return results;
}

/**
 * Action #2: createSpace — creates a validated Space document.
 * @param {SpaceContext} ctx Context.
 * @param {CreateSpaceRequest} rawInput Space creation payload.
 * @return {Promise<{ok: true, space: SpaceMetaDoc} |
 *                   {ok: false, status: number, error: string}>} Result.
 */
export async function createSpace(
  ctx: SpaceContext,
  rawInput: CreateSpaceRequest
): Promise<
  | {ok: true; space: SpaceMetaDoc}
  | {ok: false; status: number; error: string}
> {
  const parsed = CreateSpaceRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {ok: false, status: 400, error: parsed.error.issues[0].message};
  }
  const input = parsed.data;
  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const now = Timestamp.fromMillis(nowMs);

  if (input.scope === "family_shared") {
    const member = await isUserFamilyMember(
      ctx.db,
      ctx.userId,
      input.familyId!
    );
    if (!member) {
      return {ok: false, status: 403, error: "Forbidden family access"};
    }
  }

  const existingSpaces = await listSpaces(ctx);
  if (existingSpaces.length >= MAX_SPACES_PER_USER) {
    return {
      ok: false,
      status: 400,
      error: `הגעת למכסה של ${MAX_SPACES_PER_USER} מרחבים`,
    };
  }

  const spaceId = input.reservedId ?? generateSpaceId();
  const path = spaceDocPath(ctx.userId, spaceId, input.scope, input.familyId);
  const ref = ctx.db.doc(path);
  const existing = await ref.get();
  if (existing.exists) {
    return {ok: false, status: 409, error: "Space already exists"};
  }

  const meta: SpaceMetaDoc = stripUndefined({
    id: spaceId,
    title: input.title,
    description: input.description,
    icon: input.icon,
    scope: input.scope,
    familyId: input.scope === "family_shared" ? input.familyId : undefined,
    createdBy: ctx.userId,
    syncPipelineId: input.syncPipelineId,
    linkedRoutineId: null,
    fields: input.fields,
    statuses: input.statuses,
    summaryConfig: input.summaryConfig ?? null,
    sections: input.sections ?? null,
    noHardDelete: input.noHardDelete,
    isPaused: false,
    lastExternalUpdate: null,
    lastSuccessfulSyncAt: null,
    lastSyncError: null,
    recordCount: 0,
    newCount: 0,
    flagCount: 0,
    statusCounts: {},
    createdAt: now,
    updatedAt: now,
  });

  await ref.set(meta);

  // Explicit recreate clears tombstone for reserved IDs (e.g. subscriptions)
  if (input.reservedId) {
    await setSpaceTombstone(ctx.db, ctx.userId, input.reservedId, false, nowMs);
    // Re-attach orphaned subscriptions routine (preserve enabled state)
    if (input.reservedId === "subscriptions") {
      const rSnap = await ctx.db
        .collection(`users/${ctx.userId}/routines`)
        .where("title", "==", "עדכון מעקב מינויים מה־Gmail")
        .get();
      if (rSnap.docs.length > 0) {
        const routineDoc = rSnap.docs[0];
        await Promise.all([
          ref.update({linkedRoutineId: routineDoc.id}),
          routineDoc.ref.update({linkedSpaceId: "subscriptions"}),
        ]);
        meta.linkedRoutineId = routineDoc.id;
      }
    }
  }

  logAction("space.created", {
    userId: ctx.userId,
    spaceId,
    scope: input.scope,
  });
  return {ok: true, space: meta};
}

/**
 * Action #3: updateSpace — updates Space metadata with migration checks.
 * Blocks removing fields or statuses that still have records unless remapped.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {UpdateSpaceRequest} rawInput Update payload.
 * @param {SpaceLocationOpts} opts Optional scope/familyId.
 * @return {Promise<{ok: true, space: SpaceMetaDoc} |
 *                   {ok: false, status: number, error: string}>} Result.
 */
export async function updateSpace(
  ctx: SpaceContext,
  spaceId: string,
  rawInput: UpdateSpaceRequest,
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; space: SpaceMetaDoc}
  | {ok: false; status: number; error: string}
> {
  const parsed = UpdateSpaceRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {ok: false, status: 400, error: parsed.error.issues[0].message};
  }
  const input = parsed.data;
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const nextStatuses = input.statuses ?? found.meta.statuses;
  const nextFields = input.fields ?? found.meta.fields;
  const nextStatusKeys = new Set(nextStatuses.map((s) => s.key));
  const nextFieldKeys = new Set(nextFields.map((f) => f.key));

  // Migration safety checks when statuses or fields change
  if (input.statuses || input.fields) {
    const recSnap = await ctx.db.collection(recordsColPath(found.path)).get();
    const remap = input.statusRemap ?? {};
    const toRemap: Array<{
      ref: FirebaseFirestore.DocumentReference;
      to: string;
    }> = [];

    for (const d of recSnap.docs) {
      const rec = d.data() as SpaceRecordDoc;
      if (input.statuses && !nextStatusKeys.has(rec.status)) {
        const mapped = remap[rec.status];
        if (!mapped || !nextStatusKeys.has(mapped)) {
          return {
            ok: false,
            status: 409,
            error: `Cannot remove status '${rec.status}' while records use it`,
          };
        }
        toRemap.push({ref: d.ref, to: mapped});
      }
      if (input.fields) {
        for (const [fk, fv] of Object.entries(rec.fields || {})) {
          if (fv !== null && fv !== undefined && !nextFieldKeys.has(fk)) {
            return {
              ok: false,
              status: 409,
              error: `Cannot remove field '${fk}' while records contain values`,
            };
          }
        }
      }
    }

    for (let i = 0; i < toRemap.length; i += DELETE_BATCH_SIZE) {
      const batch = ctx.db.batch();
      for (const item of toRemap.slice(i, i + DELETE_BATCH_SIZE)) {
        batch.update(item.ref, {
          status: item.to,
          lastUpdatedAt: Timestamp.fromMillis(nowMs),
        });
      }
      await batch.commit();
    }
  }

  const patch: Record<string, unknown> = {
    updatedAt: Timestamp.fromMillis(nowMs),
  };
  if (input.title !== undefined) patch.title = input.title;
  if (input.description !== undefined) patch.description = input.description;
  if (input.icon !== undefined) patch.icon = input.icon;
  if (input.fields !== undefined) patch.fields = input.fields;
  if (input.statuses !== undefined) patch.statuses = input.statuses;
  if (input.summaryConfig !== undefined) {
    patch.summaryConfig = input.summaryConfig;
  }
  if (input.sections !== undefined) patch.sections = input.sections;
  if (input.noHardDelete !== undefined) patch.noHardDelete = input.noHardDelete;

  await ctx.db.doc(found.path).update(stripUndefined(patch));
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  const updated = (await ctx.db.doc(found.path).get()).data() as SpaceMetaDoc;
  logAction("space.updated", {userId: ctx.userId, spaceId: found.meta.id});
  return {ok: true, space: updated};
}

/**
 * Action #4: listRecords — returns Space metadata and paginated records.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {object} opts Pagination & location options.
 * @return {Promise<object>} Space metadata, records slice, and nextCursor.
 */
export async function listRecords(
  ctx: SpaceContext,
  spaceId: string,
  opts: SpaceLocationOpts & {limit?: number; cursor?: string} = {}
): Promise<
  | {
      ok: true;
      space: SpaceMetaDoc;
      records: SpaceRecordDoc[];
      nextCursor: string | null;
    }
  | {ok: false; status: number; error: string}
> {
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const limit = Math.min(Math.max(opts.limit ?? 100, 1), MAX_RECORDS_PER_SPACE);
  const snap = await ctx.db.collection(recordsColPath(found.path)).get();
  const all = snap.docs
    .map((d) => d.data() as SpaceRecordDoc)
    .sort((a, b) => {
      const ta = a.lastUpdatedAt?.toMillis?.() ?? 0;
      const tb = b.lastUpdatedAt?.toMillis?.() ?? 0;
      if (tb !== ta) return tb - ta;
      return a.id.localeCompare(b.id);
    });

  let startIdx = 0;
  if (opts.cursor) {
    const idx = all.findIndex((r) => r.id === opts.cursor);
    if (idx >= 0) startIdx = idx + 1;
  }

  const slice = all.slice(startIdx, startIdx + limit);
  const nextCursor =
    startIdx + limit < all.length ? slice[slice.length - 1]?.id ?? null : null;

  return {
    ok: true,
    space: found.meta,
    records: slice,
    nextCursor,
  };
}

/**
 * Action #5: setRecordStatus — persists status and auto-clears `isNew`.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 * @param {string} status New status key.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function setRecordStatus(
  ctx: SpaceContext,
  spaceId: string,
  recordId: string,
  status: string,
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; record: SpaceRecordDoc}
  | {ok: false; status: number; error: string}
> {
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const validKeys = new Set(found.meta.statuses.map((s) => s.key));
  if (!validKeys.has(status)) {
    return {ok: false, status: 400, error: "Invalid status key"};
  }

  const ref = ctx.db.doc(`${recordsColPath(found.path)}/${recordId}`);
  const snap = await ref.get();
  if (!snap.exists) return {ok: false, status: 404, error: "Record not found"};

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const patch: Record<string, unknown> = {
    status,
    isNew: false,
    lastUpdatedAt: Timestamp.fromMillis(nowMs),
  };
  if (isArchivedStatus(found.meta, status)) {
    patch.cancellationDetected = false;
  }

  await ref.update(patch);
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  const updated = (await ref.get()).data() as SpaceRecordDoc;
  logAction("space.record_status_set", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId,
    recordStatus: status,
  });
  return {ok: true, record: updated};
}

/**
 * Action #6: acknowledgeNew — clears only `isNew` (or `cancellationDetected`)
 * without altering status or any other field.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 * @param {'new' | 'cancellation'} target Flag to clear.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function acknowledgeNew(
  ctx: SpaceContext,
  spaceId: string,
  recordId: string,
  target: "new" | "cancellation" = "new",
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; record: SpaceRecordDoc}
  | {ok: false; status: number; error: string}
> {
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const ref = ctx.db.doc(`${recordsColPath(found.path)}/${recordId}`);
  const snap = await ref.get();
  if (!snap.exists) return {ok: false, status: 404, error: "Record not found"};

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const patch: Record<string, unknown> = {
    lastUpdatedAt: Timestamp.fromMillis(nowMs),
  };
  if (target === "cancellation") {
    patch.cancellationDetected = false;
  } else {
    patch.isNew = false;
  }

  await ref.update(patch);
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  const updated = (await ref.get()).data() as SpaceRecordDoc;
  logAction("space.record_acknowledged", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId,
    target,
  });
  return {ok: true, record: updated};
}

/**
 * Action #7: resolvePriceChange — accepts or keeps stored amount/currency.
 * When keeping, remembers dismissed amount/currency so next run won't re-flag.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 * @param {'accept' | 'keep'} decision User decision.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function resolvePriceChange(
  ctx: SpaceContext,
  spaceId: string,
  recordId: string,
  decision: "accept" | "keep",
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; record: SpaceRecordDoc}
  | {ok: false; status: number; error: string}
> {
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const ref = ctx.db.doc(`${recordsColPath(found.path)}/${recordId}`);
  const snap = await ref.get();
  if (!snap.exists) return {ok: false, status: 404, error: "Record not found"};

  const rec = snap.data() as SpaceRecordDoc;
  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const amountKey = findFieldKeyByRole(found.meta, "primaryAmount");
  const currencyKey = findFieldKeyByRole(found.meta, "currency");

  const nextFields = {...(rec.fields || {})};
  const edited = new Set(rec.userEditedFields || []);
  const patch: Record<string, unknown> = {
    priceChanged: false,
    lastUpdatedAt: Timestamp.fromMillis(nowMs),
  };

  if (decision === "accept") {
    if (amountKey && rec.detectedAmount !== null) {
      nextFields[amountKey] = rec.detectedAmount;
    }
    if (currencyKey && rec.detectedCurrency !== null) {
      nextFields[currencyKey] = rec.detectedCurrency;
    }
    patch.fields = nextFields;
    patch.detectedAmount = null;
    patch.detectedCurrency = null;
    patch.dismissedAmount = null;
    patch.dismissedCurrency = null;
  } else {
    patch.dismissedAmount = rec.detectedAmount;
    patch.dismissedCurrency = rec.detectedCurrency;
    patch.detectedAmount = null;
    patch.detectedCurrency = null;
    if (amountKey) edited.add(amountKey);
    if (currencyKey) edited.add(currencyKey);
    patch.userEditedFields = Array.from(edited);
  }

  await ref.update(patch);
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  const updated = (await ref.get()).data() as SpaceRecordDoc;
  logAction("space.price_change_resolved", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId,
    decision,
  });
  return {ok: true, record: updated};
}

/**
 * Action #8: addRecord — UI-only manual record creation (`source: 'user'`).
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {unknown} rawInput Record input.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function addRecord(
  ctx: SpaceContext,
  spaceId: string,
  rawInput: unknown,
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; record: SpaceRecordDoc}
  | {ok: false; status: number; error: string}
> {
  const parsed = AddSpaceRecordRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {ok: false, status: 400, error: parsed.error.issues[0].message};
  }
  const input = parsed.data;
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  if ((found.meta.recordCount || 0) >= MAX_RECORDS_PER_SPACE) {
    return {
      ok: false,
      status: 400,
      error: `הגעת למכסה של ${MAX_RECORDS_PER_SPACE} פריטים במרחב`,
    };
  }

  const validStatus = input.status ?? getDefaultManualStatus(found.meta);
  if (!found.meta.statuses.some((s) => s.key === validStatus)) {
    return {ok: false, status: 400, error: "Invalid status key"};
  }

  const fieldCheck = validateFieldsAgainstSchema(
    found.meta.fields,
    input.fields
  );
  if (!fieldCheck.ok) {
    return {ok: false, status: 400, error: fieldCheck.error};
  }

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const now = Timestamp.fromMillis(nowMs);
  const recordId = `rec_${crypto.randomBytes(8).toString("hex")}`;
  const edited = ["name", ...Object.keys(fieldCheck.cleaned)];
  if (input.unknownNote !== undefined) edited.push("unknownNote");

  const record: SpaceRecordDoc = stripUndefined({
    id: recordId,
    name: input.name,
    unknownNote: input.unknownNote ?? null,
    seedKey: null,
    status: validStatus,
    fields: fieldCheck.cleaned,
    createdSource: "user",
    userEditedFields: Array.from(new Set(edited)),
    isNew: false,
    priceChanged: false,
    detectedAmount: null,
    detectedCurrency: null,
    dismissedAmount: null,
    dismissedCurrency: null,
    chargedAfterCancel: false,
    cancellationDetected: false,
    lastSourceMessageId: null,
    lastSourceSender: null,
    lastUpdatedAt: now,
    createdAt: now,
  });

  await ctx.db.doc(`${recordsColPath(found.path)}/${recordId}`).set(record);
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  logAction("space.record_added", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId,
    source: "user",
  });
  return {ok: true, record};
}

/**
 * Action #9: updateRecord — UI-only manual edit. Preserves original
 * `createdSource` and appends edited keys to `userEditedFields`.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 * @param {unknown} rawInput Update payload.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function updateRecord(
  ctx: SpaceContext,
  spaceId: string,
  recordId: string,
  rawInput: unknown,
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; record: SpaceRecordDoc}
  | {ok: false; status: number; error: string}
> {
  const parsed = UpdateSpaceRecordRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {ok: false, status: 400, error: parsed.error.issues[0].message};
  }
  const input = parsed.data;
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const ref = ctx.db.doc(`${recordsColPath(found.path)}/${recordId}`);
  const snap = await ref.get();
  if (!snap.exists) return {ok: false, status: 404, error: "Record not found"};

  const rec = snap.data() as SpaceRecordDoc;
  const nextFields = {...(rec.fields || {})};
  const edited = new Set(rec.userEditedFields || []);
  const amountKey = findFieldKeyByRole(found.meta, "primaryAmount");
  const currencyKey = findFieldKeyByRole(found.meta, "currency");

  if (input.fields) {
    const fieldCheck = validateFieldsAgainstSchema(
      found.meta.fields,
      input.fields
    );
    if (!fieldCheck.ok) {
      return {ok: false, status: 400, error: fieldCheck.error};
    }
    for (const [k, v] of Object.entries(fieldCheck.cleaned)) {
      nextFields[k] = v;
      edited.add(k);
    }
  }

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const patch: Record<string, unknown> = {
    fields: nextFields,
    userEditedFields: Array.from(edited),
    lastUpdatedAt: Timestamp.fromMillis(nowMs),
  };

  if (input.name !== undefined) {
    patch.name = input.name;
    edited.add("name");
    patch.userEditedFields = Array.from(edited);
  }
  if (input.unknownNote !== undefined) {
    patch.unknownNote = input.unknownNote;
    edited.add("unknownNote");
    patch.userEditedFields = Array.from(edited);
  }

  if (
    input.fields &&
    ((amountKey && amountKey in input.fields) ||
      (currencyKey && currencyKey in input.fields))
  ) {
    patch.priceChanged = false;
    patch.detectedAmount = null;
    patch.detectedCurrency = null;
    patch.dismissedAmount = null;
    patch.dismissedCurrency = null;
  }

  await ref.update(stripUndefined(patch));
  await recomputeSpaceCounters(ctx.db, found.path, nowMs);

  const updated = (await ref.get()).data() as SpaceRecordDoc;
  logAction("space.record_updated", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId,
    source: "user",
  });
  return {ok: true, record: updated};
}

/**
 * Checks whether an incoming ISO date is strictly older than stored ISO date.
 * @param {string | null | undefined} incoming Incoming date (`YYYY-MM-DD`).
 * @param {string | null | undefined} stored Stored date (`YYYY-MM-DD`).
 * @return {boolean} True if incoming is strictly older.
 */
function isDateOlder(
  incoming: unknown,
  stored: unknown
): boolean {
  if (typeof incoming !== "string" || typeof stored !== "string") return false;
  return incoming.slice(0, 10) < stored.slice(0, 10);
}

/**
 * Checks whether a stored ISO date (`YYYY-MM-DD`) is already in the past.
 * @param {unknown} stored Stored date value.
 * @param {string} todayIso Today's ISO date (`YYYY-MM-DD`).
 * @return {boolean} True if stored date < today.
 */
function isPastDate(stored: unknown, todayIso: string): boolean {
  if (typeof stored !== "string" || !/^\d{4}-\d{2}-\d{2}/.test(stored)) {
    return false;
  }
  return stored.slice(0, 10) < todayIso;
}

/**
 * Action #10: upsertRecord — server-only external/routine upsert.
 * Protects user `status`, `userEditedFields` (except past dueDate replaced by
 * newer receipt), detects amount+currency mismatches, chargedAfterCancel, and
 * cancellationDetected, and returns a structured outcome.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {UpsertRecordPayload} rawPayload External payload.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<UpsertRecordResult>} Outcome & recordId.
 */
export async function upsertRecord(
  ctx: SpaceContext,
  spaceId: string,
  rawPayload: UpsertRecordPayload,
  opts: SpaceLocationOpts = {}
): Promise<UpsertRecordResult> {
  const parsed = UpsertRecordPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    throw new Error(`Invalid upsertRecord payload: ${parsed.error.message}`);
  }
  const payload = parsed.data;
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found || found.meta.isPaused) {
    return {outcome: "unchanged", recordId: null};
  }

  // Refunds and failed payments never create or alter subscription pricing
  if (payload.eventKind === "refund" || payload.eventKind === "failed") {
    return {outcome: "unchanged", recordId: null};
  }

  const fieldCheck = validateFieldsAgainstSchema(
    found.meta.fields,
    payload.fields
  );
  if (!fieldCheck.ok) {
    throw new Error(`Invalid upsertRecord fields: ${fieldCheck.error}`);
  }

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const now = Timestamp.fromMillis(nowMs);
  const todayIso = new Date(nowMs).toISOString().slice(0, 10);
  const colPath = recordsColPath(found.path);

  const canonicalSeedKey = payload.seedKey ?
    payload.seedKey :
    buildSeedKey(payload.name);
  const normIncomingName = normalizeEntityName(payload.name);

  const amountKey = findFieldKeyByRole(found.meta, "primaryAmount");
  const currencyKey = findFieldKeyByRole(found.meta, "currency");
  const dueDateKey = findFieldKeyByRole(found.meta, "dueDate");
  const receiptDateKey = findFieldKeyByRole(found.meta, "receiptDate");

  const result = await ctx.db.runTransaction(
    async (tx): Promise<UpsertRecordResult> => {
      const spaceSnap = await tx.get(ctx.db.doc(found.path));
      if (!spaceSnap.exists) return {outcome: "unchanged", recordId: null};
      const meta = spaceSnap.data() as SpaceMetaDoc;
      if (meta.isPaused) return {outcome: "unchanged", recordId: null};

      // 1) Try deterministic ID lookup by seedKey
      const detId = deterministicRecordId(canonicalSeedKey);
      let matchedRef = ctx.db.doc(`${colPath}/${detId}`);
      let matchedSnap = await tx.get(matchedRef);

      // 2) Fallback: match by seedKey or normalized name (for manual items)
      if (!matchedSnap.exists) {
        const allSnap = await tx.get(ctx.db.collection(colPath));
        for (const doc of allSnap.docs) {
          const rec = doc.data() as SpaceRecordDoc;
          if (rec.seedKey && rec.seedKey === canonicalSeedKey) {
            matchedRef = doc.ref;
            matchedSnap = doc;
            break;
          }
          if (
            !rec.seedKey &&
            normIncomingName &&
            normalizeEntityName(rec.name) === normIncomingName
          ) {
            matchedRef = doc.ref;
            matchedSnap = doc;
            break;
          }
        }
      }

      // Create new record
      if (!matchedSnap.exists) {
        if (payload.eventKind === "cancellation") {
          return {outcome: "unchanged", recordId: null};
        }
        const recordId = detId;
        const newRec: SpaceRecordDoc = stripUndefined({
          id: recordId,
          name: payload.name,
          unknownNote: payload.unknownNote ?? null,
          seedKey: canonicalSeedKey,
          status: getDefaultNewStatus(meta),
          fields: fieldCheck.cleaned,
          createdSource: payload.source,
          userEditedFields: [],
          isNew: true,
          priceChanged: false,
          detectedAmount: null,
          detectedCurrency: null,
          dismissedAmount: null,
          dismissedCurrency: null,
          chargedAfterCancel: false,
          cancellationDetected: false,
          lastSourceMessageId: payload.sourceMessageId ?? null,
          lastSourceSender: payload.sourceSender ?? null,
          lastUpdatedAt: now,
          createdAt: now,
        });
        tx.set(ctx.db.doc(`${colPath}/${recordId}`), newRec);
        tx.update(ctx.db.doc(found.path), {
          lastExternalUpdate: {source: payload.source, timestamp: now},
          updatedAt: now,
        });
        return {outcome: "created", recordId};
      }

      // Update existing record
      const existing = matchedSnap.data() as SpaceRecordDoc;
      const edited = new Set(existing.userEditedFields || []);
      const storedReceiptDate = receiptDateKey ?
        existing.fields?.[receiptDateKey] :
        undefined;
      const incomingReceiptDate = receiptDateKey ?
        fieldCheck.cleaned[receiptDateKey] :
        undefined;

      // Ignore strictly older receipts
      if (isDateOlder(incomingReceiptDate, storedReceiptDate)) {
        return {outcome: "unchanged", recordId: existing.id};
      }

      const patch: Record<string, unknown> = {
        lastUpdatedAt: now,
      };
      if (!existing.seedKey) {
        patch.seedKey = canonicalSeedKey;
      }
      if (payload.sourceMessageId !== undefined) {
        patch.lastSourceMessageId = payload.sourceMessageId;
      }
      if (payload.sourceSender !== undefined) {
        patch.lastSourceSender = payload.sourceSender;
      }

      // Cancellation email: preserve status, flag cancellationDetected
      if (payload.eventKind === "cancellation") {
        if (isArchivedStatus(meta, existing.status)) {
          return {outcome: "unchanged", recordId: existing.id};
        }
        patch.cancellationDetected = true;
        tx.update(matchedRef, stripUndefined(patch));
        tx.update(ctx.db.doc(found.path), {
          lastExternalUpdate: {source: payload.source, timestamp: now},
          updatedAt: now,
        });
        return {outcome: "cancellationDetected", recordId: existing.id};
      }

      // Merge non-protected fields (allow past dueDate update)
      const nextFields: Record<string, SpaceFieldValue> = {
        ...(existing.fields || {}),
      };
      const isNewerReceipt =
        typeof incomingReceiptDate === "string" &&
        (typeof storedReceiptDate !== "string" ||
          incomingReceiptDate > storedReceiptDate);

      for (const [k, v] of Object.entries(fieldCheck.cleaned)) {
        if (k === amountKey || k === currencyKey) continue;
        if (edited.has(k)) {
          const canOverridePastDue =
            k === dueDateKey &&
            isNewerReceipt &&
            isPastDate(existing.fields?.[k], todayIso);
          if (!canOverridePastDue) continue;
        }
        nextFields[k] = v;
      }

      // Later paid charge clears cancellationDetected
      if (payload.eventKind === "charge" && existing.cancellationDetected) {
        patch.cancellationDetected = false;
      }

      // Charge after cancel: preserve archived status, flag chargedAfterCancel
      if (
        payload.eventKind === "charge" &&
        isArchivedStatus(meta, existing.status)
      ) {
        patch.chargedAfterCancel = true;
        patch.fields = nextFields;
        tx.update(matchedRef, stripUndefined(patch));
        tx.update(ctx.db.doc(found.path), {
          lastExternalUpdate: {source: payload.source, timestamp: now},
          updatedAt: now,
        });
        return {outcome: "chargedAfterCancel", recordId: existing.id};
      }

      // Amount & currency comparison (never silently overwrite mismatch)
      let outcome: UpsertRecordResult["outcome"] = "unchanged";
      const incomingAmt = amountKey ? fieldCheck.cleaned[amountKey] : undefined;
      const incomingCur = currencyKey ?
        fieldCheck.cleaned[currencyKey] :
        undefined;
      const storedAmt = amountKey ? existing.fields?.[amountKey] : undefined;
      const storedCur = currencyKey ?
        existing.fields?.[currencyKey] :
        undefined;

      const hasIncomingAmt = typeof incomingAmt === "number";
      const hasStoredAmt = typeof storedAmt === "number";

      if (hasIncomingAmt && !hasStoredAmt && !edited.has(amountKey!)) {
        nextFields[amountKey!] = incomingAmt;
        if (currencyKey && typeof incomingCur === "string") {
          nextFields[currencyKey] = incomingCur;
        }
      } else if (hasIncomingAmt && hasStoredAmt) {
        const amtDiffers = Math.abs(incomingAmt - storedAmt) > 0.001;
        const curDiffers =
          currencyKey !== undefined &&
          typeof incomingCur === "string" &&
          typeof storedCur === "string" &&
          incomingCur !== storedCur;

        if (amtDiffers || curDiffers) {
          const matchesDismissed =
            existing.dismissedAmount !== null &&
            Math.abs(incomingAmt - existing.dismissedAmount) <= 0.001 &&
            (existing.dismissedCurrency ?? null) ===
              (typeof incomingCur === "string" ? incomingCur : null);

          if (!matchesDismissed) {
            patch.priceChanged = true;
            patch.detectedAmount = incomingAmt;
            patch.detectedCurrency =
              typeof incomingCur === "string" ? incomingCur : null;
            outcome = "priceChanged";
          }
        }
      }

      if (
        payload.unknownNote !== undefined &&
        !edited.has("unknownNote")
      ) {
        patch.unknownNote = payload.unknownNote;
      }

      patch.fields = nextFields;
      tx.update(matchedRef, stripUndefined(patch));
      tx.update(ctx.db.doc(found.path), {
        lastExternalUpdate: {source: payload.source, timestamp: now},
        updatedAt: now,
      });
      return {outcome, recordId: existing.id};
    }
  );

  await recomputeSpaceCounters(ctx.db, found.path, nowMs);
  logAction("space.record_upserted", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    recordId: result.recordId ?? "none",
    outcome: result.outcome,
    source: payload.source,
  });
  return result;
}

/**
 * Action #11: setSpacePaused — toggles `isPaused` independently of routines.
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {boolean} isPaused Pause flag.
 * @param {SpaceLocationOpts} opts Location options.
 * @return {Promise<object>} Result.
 */
export async function setSpacePaused(
  ctx: SpaceContext,
  spaceId: string,
  isPaused: boolean,
  opts: SpaceLocationOpts = {}
): Promise<
  | {ok: true; space: SpaceMetaDoc}
  | {ok: false; status: number; error: string}
> {
  const found = await resolveAuthorizedSpace(ctx, spaceId, opts);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  await ctx.db.doc(found.path).update({
    isPaused,
    updatedAt: Timestamp.fromMillis(nowMs),
  });
  const updated = (await ctx.db.doc(found.path).get()).data() as SpaceMetaDoc;
  logAction("space.pause_changed", {
    userId: ctx.userId,
    spaceId: found.meta.id,
    isPaused,
  });
  return {ok: true, space: updated};
}

/**
 * Action #12: deleteSpace — confirms deletion, acquires sync lock, deletes
 * records recursively, clears linked routine reference, and sets tombstone
 * for reserved IDs (e.g. `subscriptions`).
 * @param {SpaceContext} ctx Context.
 * @param {string} spaceId Space ID.
 * @param {object} options Deletion options.
 * @return {Promise<object>} Result.
 */
export async function deleteSpace(
  ctx: SpaceContext,
  spaceId: string,
  options: SpaceLocationOpts & {
    confirm: boolean;
    linkedRoutineAction?: "pause" | "delete";
  }
): Promise<{ok: true} | {ok: false; status: number; error: string}> {
  if (options.confirm !== true) {
    return {ok: false, status: 400, error: "Explicit confirmation required"};
  }
  const found = await resolveAuthorizedSpace(ctx, spaceId, options);
  if (!found) return {ok: false, status: 404, error: "Space not found"};

  if (
    found.meta.scope === "family_shared" &&
    found.meta.createdBy !== ctx.userId
  ) {
    return {
      ok: false,
      status: 403,
      error: "Only the Space creator can delete a shared Space",
    };
  }

  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const locked = await acquireSpaceSyncLock(
    ctx.db,
    ctx.userId,
    found.meta.id,
    nowMs
  );
  if (!locked) {
    return {
      ok: false,
      status: 409,
      error: "המרחב מסתנכרן כרגע — נסה שוב בעוד מספר שניות",
    };
  }

  try {
    // Chunked recursive delete of all records
    const recSnap = await ctx.db.collection(recordsColPath(found.path)).get();
    for (let i = 0; i < recSnap.docs.length; i += DELETE_BATCH_SIZE) {
      const batch = ctx.db.batch();
      for (const d of recSnap.docs.slice(i, i + DELETE_BATCH_SIZE)) {
        batch.delete(d.ref);
      }
      await batch.commit();
    }

    // Handle linked routine safely and clear linkedSpaceId
    if (found.meta.linkedRoutineId) {
      const routineRef = ctx.db.doc(
        `users/${ctx.userId}/routines/${found.meta.linkedRoutineId}`
      );
      const routineSnap = await routineRef.get();
      if (routineSnap.exists) {
        if (options.linkedRoutineAction === "delete") {
          await routineRef.delete();
        } else {
          await routineRef.update({
            enabled: false,
            linkedSpaceId: null,
          });
        }
      }
    }

    // Set tombstone for reserved Space ID so lazy provisioning won't revive it
    if (found.meta.id === "subscriptions" && found.meta.scope === "private") {
      await setSpaceTombstone(ctx.db, ctx.userId, "subscriptions", true, nowMs);
    }

    await ctx.db.doc(found.path).delete();
    logAction("space.deleted", {
      userId: ctx.userId,
      spaceId: found.meta.id,
      scope: found.meta.scope,
      linkedRoutineAction: options.linkedRoutineAction ?? "pause",
    });
    return {ok: true};
  } finally {
    await releaseSpaceSyncLock(ctx.db, ctx.userId, found.meta.id);
  }
}

/**
 * Extracts optional scope/familyId query params from a request.
 * @param {Request} req HTTP request.
 * @return {SpaceLocationOpts} Parsed location options.
 */
function readLocationOpts(req: Request): SpaceLocationOpts {
  const scopeRaw = req.query?.scope;
  const familyRaw = req.query?.familyId;
  const opts: SpaceLocationOpts = {};
  if (scopeRaw === "private" || scopeRaw === "family_shared") {
    opts.scope = scopeRaw;
  }
  if (typeof familyRaw === "string" && familyRaw.trim().length > 0) {
    opts.familyId = familyRaw.trim();
  }
  return opts;
}

/**
 * Authenticates session & origin for Spaces HTTP endpoints.
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {boolean} requireOrigin Check Origin header on mutations.
 * @return {Promise<SpaceContext | null>} Verified context or null if responded.
 */
async function requireSpaceAuth(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  requireOrigin: boolean
): Promise<SpaceContext | null> {
  if (requireOrigin && !verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden origin"});
    return null;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return null;
  }
  return {db: deps.db, userId: session.userId, nowMs: deps.nowMs};
}

/**
 * GET /assistant/api/spaces
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 */
export async function handleListSpaces(
  req: Request,
  res: Response,
  deps: SpacesApiDeps
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, false);
    if (!ctx) return;
    const spaces = await listSpaces(ctx);
    res.status(200).json({spaces});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 */
export async function handleCreateSpace(
  req: Request,
  res: Response,
  deps: SpacesApiDeps
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const result = await createSpace(ctx, req.body);
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(201).json({space: result.space});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * PATCH /assistant/api/spaces/:spaceId
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 */
export async function handleUpdateSpace(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const result = await updateSpace(
      ctx,
      spaceId,
      req.body,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({space: result.space});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces/:spaceId/pause
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 */
export async function handleSetSpacePaused(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const parsed = SetSpacePausedRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({error: parsed.error.issues[0].message});
      return;
    }
    const result = await setSpacePaused(
      ctx,
      spaceId,
      parsed.data.isPaused,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({space: result.space});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * DELETE /assistant/api/spaces/:spaceId
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 */
export async function handleDeleteSpace(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const parsed = DeleteSpaceRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({error: parsed.error.issues[0].message});
      return;
    }
    const result = await deleteSpace(ctx, spaceId, {
      ...readLocationOpts(req),
      confirm: parsed.data.confirm,
      linkedRoutineAction: parsed.data.linkedRoutineAction,
    });
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({ok: true});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * GET /assistant/api/spaces/:spaceId/records
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 */
export async function handleListSpaceRecords(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, false);
    if (!ctx) return;
    const limit =
      typeof req.query?.limit === "string" ?
        Number(req.query.limit) :
        undefined;
    const cursor =
      typeof req.query?.cursor === "string" ? req.query.cursor : undefined;
    const result = await listRecords(ctx, spaceId, {
      ...readLocationOpts(req),
      limit: Number.isFinite(limit) ? limit : undefined,
      cursor,
    });
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({
      space: result.space,
      records: result.records,
      nextCursor: result.nextCursor,
    });
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces/:spaceId/records
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 */
export async function handleAddSpaceRecord(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const result = await addRecord(
      ctx,
      spaceId,
      req.body,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(201).json({record: result.record});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * PATCH /assistant/api/spaces/:spaceId/records/:recordId
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 */
export async function handleUpdateSpaceRecord(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string,
  recordId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const result = await updateRecord(
      ctx,
      spaceId,
      recordId,
      req.body,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({record: result.record});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces/:spaceId/records/:recordId/status
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 */
export async function handleSetSpaceRecordStatus(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string,
  recordId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const parsed = SetRecordStatusRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({error: parsed.error.issues[0].message});
      return;
    }
    const result = await setRecordStatus(
      ctx,
      spaceId,
      recordId,
      parsed.data.status,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({record: result.record});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces/:spaceId/records/:recordId/acknowledge
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 */
export async function handleAcknowledgeSpaceRecord(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string,
  recordId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const parsed = AcknowledgeRecordRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({error: parsed.error.issues[0].message});
      return;
    }
    const result = await acknowledgeNew(
      ctx,
      spaceId,
      recordId,
      parsed.data.target,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({record: result.record});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/spaces/:spaceId/records/:recordId/resolve-price
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacesApiDeps} deps Dependencies.
 * @param {string} spaceId Space ID.
 * @param {string} recordId Record ID.
 */
export async function handleResolveSpacePriceChange(
  req: Request,
  res: Response,
  deps: SpacesApiDeps,
  spaceId: string,
  recordId: string
): Promise<void> {
  try {
    const ctx = await requireSpaceAuth(req, res, deps, true);
    if (!ctx) return;
    const parsed = ResolvePriceChangeRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({error: parsed.error.issues[0].message});
      return;
    }
    const result = await resolvePriceChange(
      ctx,
      spaceId,
      recordId,
      parsed.data.decision,
      readLocationOpts(req)
    );
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(200).json({record: result.record});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}
