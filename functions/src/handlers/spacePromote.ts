import {GoogleGenAI} from "@google/genai";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {z} from "zod";
import {
  CreateSpaceRequest,
  CreateSpaceRequestSchema,
  RoutineDoc,
  SPACE_ICON_ALLOWLIST,
  SpaceFieldDef,
  SpaceFieldValue,
  SpaceMetaDoc,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";
import {
  sanitizeXmlVar,
  stripAllUrls,
} from "../utils/promptSafety.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";
import {
  buildSeedKey,
  createSpace,
  SpaceContext,
} from "./spaces.js";
import {
  redactSensitiveText,
  SUBSCRIPTIONS_ROUTINE_TITLE,
  SUBSCRIPTIONS_SPACE_ID,
} from "./subscriptionsSpace.js";

const DEFAULT_LOCATION = "eu";
const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const PROMOTE_LOCK_TTL_MS = 60 * 1000;

export interface SpacePromoteDeps extends MagicLinkDeps {
  db: Firestore;
  projectId: string;
  vertexLocation?: string;
  vertexModel?: string;
  nowMs?: () => number;
  proposeSchema?: (routine: RoutineDoc) => Promise<{
    suitable: boolean;
    reasonHe?: string;
    draft?: CreateSpaceRequest;
  }>;
}

export interface GenericExtractedItem {
  name: string;
  seedKey: string;
  fields: Record<string, SpaceFieldValue>;
  unknownNote?: string | null;
  attentionReason?: string | null;
}

const PromoteProposalEnvelopeSchema = z.object({
  suitable: z.boolean(),
  reasonHe: z.string().trim().max(300).optional(),
  draft: CreateSpaceRequestSchema.optional(),
});

/**
 * Builds a dynamic Zod schema for a single Space's `fields` definition so
 * LLM-extracted records are strictly validated per Space at runtime.
 * @param {SpaceFieldDef[]} fieldDefs Space field definitions.
 * @return {z.ZodObject} Dynamic Zod schema for record fields.
 */
export function buildDynamicFieldsSchema(
  fieldDefs: SpaceFieldDef[]
): z.ZodObject<Record<string, z.ZodTypeAny>> {
  const shape: Record<string, z.ZodTypeAny> = {};
  for (const f of fieldDefs) {
    let fieldSchema: z.ZodTypeAny;
    switch (f.type) {
    case "number":
    case "currency":
      fieldSchema = z.number().finite().nullable().optional();
      break;
    case "boolean":
      fieldSchema = z.boolean().nullable().optional();
      break;
    case "date":
      fieldSchema = z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}/)
        .transform((s) => s.slice(0, 10))
        .nullable()
        .optional();
      break;
    case "select":
      if (f.options && f.options.length > 0) {
        const allowed = new Set(f.options.map((o) => o.value));
        fieldSchema = z
          .string()
          .refine((v) => allowed.has(v), "Invalid option")
          .nullable()
          .optional();
      } else {
        fieldSchema = z.string().max(40).nullable().optional();
      }
      break;
    case "note":
      fieldSchema = z.string().max(500).nullable().optional();
      break;
    case "text":
    default:
      fieldSchema = z.string().max(200).nullable().optional();
      break;
    }
    shape[f.key] = fieldSchema;
  }
  return z.object(shape).strict();
}

/**
 * Validates, redacts PII/URLs, and assigns canonical seedKeys to raw
 * LLM-extracted items for any generic Space (B6 pipeline stage 3).
 * Drops invalid individual items without crashing the whole run.
 * @param {SpaceMetaDoc} space Target Space schema metadata.
 * @param {unknown[]} rawItems Raw JSON array items from Vertex AI.
 * @return {GenericExtractedItem[]} Clean validated items.
 */
export function validateAndRedactGenericItems(
  space: SpaceMetaDoc,
  rawItems: unknown[]
): GenericExtractedItem[] {
  const fieldsSchema = buildDynamicFieldsSchema(space.fields);
  const itemSchema = z.object({
    name: z.string().trim().min(1).max(120),
    qualifier: z.string().trim().max(80).nullable().optional(),
    fields: fieldsSchema.default({}),
    unknownNote: z.string().trim().max(300).nullable().optional(),
    attentionReason: z.string().trim().max(200).nullable().optional(),
  });

  const clean: GenericExtractedItem[] = [];
  for (const raw of rawItems) {
    const parsed = itemSchema.safeParse(raw);
    if (!parsed.success) continue;
    const d = parsed.data;
    const safeName = redactSensitiveText(d.name).slice(0, 120);
    if (!safeName) continue;
    const safeFields: Record<string, SpaceFieldValue> = {};
    for (const [k, v] of Object.entries(d.fields)) {
      if (typeof v === "string") {
        safeFields[k] = redactSensitiveText(v).slice(0, 500);
      } else if (v !== undefined) {
        safeFields[k] = v as SpaceFieldValue;
      }
    }
    clean.push({
      name: safeName,
      seedKey: buildSeedKey(safeName, d.qualifier),
      fields: safeFields,
      unknownNote: d.unknownNote ?
        redactSensitiveText(d.unknownNote).slice(0, 300) :
        null,
      attentionReason: d.attentionReason ?
        redactSensitiveText(d.attentionReason).slice(0, 200) :
        null,
    });
  }
  return clean;
}

/**
 * Generates a structured Space schema proposal from a routine's prompt.
 * Rejects unsuitable routines (e.g. free-form daily news digests).
 * @param {SpacePromoteDeps} deps Dependencies.
 * @param {RoutineDoc} routine Routine document.
 * @return {Promise<object>} Proposal envelope.
 */
export async function proposeSpaceSchemaFromRoutine(
  deps: SpacePromoteDeps,
  routine: RoutineDoc
): Promise<{
  suitable: boolean;
  reasonHe?: string;
  draft?: CreateSpaceRequest;
}> {
  if (deps.proposeSchema) {
    return deps.proposeSchema(routine);
  }

  const ai = new GoogleGenAI({
    vertexai: true,
    project: deps.projectId,
    location: deps.vertexLocation ?? DEFAULT_LOCATION,
  });

  const icons = SPACE_ICON_ALLOWLIST.join(" ");
  const prompt =
    "Decide whether this scheduled assistant routine is suitable to be " +
    "promoted into a persistent living tracker Space (list of entities with " +
    "fields and user-owned statuses).\n" +
    "SUITABLE examples: recurring bills/subscriptions, school/kids events, " +
    "project tasks, travel packing, birthdays/meetups.\n" +
    "UNSUITABLE examples: daily news digest, motivational quotes, weather " +
    "report, open-ended advice with no persistent item lifecycle.\n" +
    "Return strictly JSON:\n" +
    "If unsuitable: { \"suitable\": false, \"reasonHe\": \"שגרה זו מתאימה " +
    "יותר כסיכום בצ׳אט או מסמך, ולא כמרחב מעקב חי.\" }\n" +
    "If suitable: { \"suitable\": true, \"draft\": { \"title\": \"...\", " +
    "\"description\": \"...\", \"icon\": one of [" + icons + "], " +
    "\"scope\": \"private\", \"noHardDelete\": true, " +
    "\"fields\": [{ \"key\": \"camelCase\", \"label\": \"עברית\", " +
    "\"type\": \"text|number|currency|date|select|boolean|note\", " +
    "\"showInCard\": true }], " +
    "\"statuses\": [{ \"key\": \"snake_case\", \"label\": \"עברית\", " +
    "\"color\": \"green|amber|red|blue|gray\", " +
    "\"isDefaultManual\"?: true, \"isDefaultNew\"?: true, " +
    "\"isArchived\"?: true }] } }.\n" +
    "NEVER use field keys 'name' or 'unknownNote'.\n\n" +
    `<routine_title>${sanitizeXmlVar(routine.title)}</routine_title>\n` +
    `<routine_prompt>${sanitizeXmlVar(routine.prompt)}</routine_prompt>\n` +
    `<sources>${sanitizeXmlVar(routine.allowedSources.join(","))}</sources>`;

  const resp = await ai.models.generateContent({
    model: deps.vertexModel ?? DEFAULT_MODEL,
    contents: [{role: "user", parts: [{text: prompt}]}],
    config: {
      responseMimeType: "application/json",
      temperature: 0,
    },
  });

  let parsedRaw: unknown;
  try {
    parsedRaw = JSON.parse(resp.text || "{}");
  } catch {
    return {
      suitable: false,
      reasonHe: "לא הצלחתי להפיק הצעת סכמה תקינה מהרוטינה.",
    };
  }
  const checked = PromoteProposalEnvelopeSchema.safeParse(parsedRaw);
  if (!checked.success) {
    return {
      suitable: false,
      reasonHe: "שגרה זו מתאימה יותר כסיכום בצ׳אט או מסמך, ולא כמרחב מעקב חי.",
    };
  }
  if (!checked.data.suitable || !checked.data.draft) {
    return {
      suitable: false,
      reasonHe:
        stripAllUrls(checked.data.reasonHe || "") ||
        "שגרה זו מתאימה יותר כסיכום בצ׳אט או מסמך, ולא כמרחב מעקב חי.",
    };
  }
  return {
    suitable: true,
    draft: checked.data.draft,
  };
}

/**
 * Checks if a routine has Gmail access (blocked from linking to family_shared).
 * @param {RoutineDoc} routine Routine document.
 * @return {boolean} True if routine includes Gmail source.
 */
export function routineUsesGmail(routine: RoutineDoc): boolean {
  return (routine.allowedSources ?? []).includes("gmail");
}

/**
 * Action #13 Step B: Idempotent promoteRoutineConfirm.
 * Uses a transaction lock so double-tap Confirm never creates two Spaces.
 * @param {SpaceContext} ctx Space context.
 * @param {string} routineId Routine ID.
 * @param {unknown} rawDraft Confirmed Space metadata draft.
 * @return {Promise<object>} Created or already-linked Space result.
 */
export async function promoteRoutineConfirm(
  ctx: SpaceContext,
  routineId: string,
  rawDraft: unknown
): Promise<
  | {ok: true; spaceId: string; alreadyLinked?: boolean}
  | {ok: false; status: number; error: string}
> {
  const parsed = CreateSpaceRequestSchema.safeParse(rawDraft);
  if (!parsed.success) {
    return {ok: false, status: 400, error: parsed.error.issues[0].message};
  }
  const draft = parsed.data;
  const nowMs = ctx.nowMs ? ctx.nowMs() : Date.now();
  const routineRef = ctx.db.doc(`users/${ctx.userId}/routines/${routineId}`);

  // Acquire short idempotency lock inside a transaction
  const lockResult = await ctx.db.runTransaction(
    async (
      tx
    ): Promise<
      | {state: "ready"; routine: RoutineDoc}
      | {state: "already"; spaceId: string}
      | {state: "missing"}
      | {state: "busy"}
    > => {
      const snap = await tx.get(routineRef);
      if (!snap.exists) return {state: "missing"};
      const data = snap.data() as RoutineDoc & {
        promoteLockUntilMs?: number;
      };
      if (data.linkedSpaceId) {
        return {state: "already", spaceId: data.linkedSpaceId};
      }
      if (
        typeof data.promoteLockUntilMs === "number" &&
        data.promoteLockUntilMs > nowMs
      ) {
        return {state: "busy"};
      }
      tx.update(routineRef, {
        promoteLockUntilMs: nowMs + PROMOTE_LOCK_TTL_MS,
      });
      return {state: "ready", routine: data};
    }
  );

  if (lockResult.state === "missing") {
    return {ok: false, status: 404, error: "Routine not found"};
  }
  if (lockResult.state === "already") {
    return {ok: true, spaceId: lockResult.spaceId, alreadyLinked: true};
  }
  if (lockResult.state === "busy") {
    return {
      ok: false,
      status: 409,
      error: "קידום הרוטינה כבר מתבצע — נסה שוב בעוד רגע.",
    };
  }

  try {
    // Hard privacy rule: personal Gmail routines cannot link to family_shared
    if (
      draft.scope === "family_shared" &&
      routineUsesGmail(lockResult.routine)
    ) {
      return {
        ok: false,
        status: 400,
        error: "לא ניתן לקשר רוטינת Gmail אישית למרחב משפחתי משותף.",
      };
    }

    const created = await createSpace(ctx, draft);
    if (!created.ok) {
      return created;
    }

    const spacePath =
      draft.scope === "family_shared" && draft.familyId ?
        `family_shared/${draft.familyId}/spaces/${created.space.id}` :
        `users/${ctx.userId}/spaces/${created.space.id}`;

    await Promise.all([
      ctx.db.doc(spacePath).update({
        linkedRoutineId: routineId,
        updatedAt: Timestamp.fromMillis(nowMs),
      }),
      routineRef.update({
        linkedSpaceId: created.space.id,
        promoteLockUntilMs: null,
      }),
    ]);

    logAction("space.promoted_from_routine", {
      userId: ctx.userId,
      routineId,
      spaceId: created.space.id,
      scope: draft.scope,
    });
    return {ok: true, spaceId: created.space.id};
  } catch (err) {
    await routineRef.update({promoteLockUntilMs: null}).catch(() => undefined);
    throw err;
  }
}

/**
 * POST /assistant/api/routines/:routineId/promote/preview
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacePromoteDeps} deps Dependencies.
 * @param {string} routineId Routine ID.
 */
export async function handlePromoteRoutinePreview(
  req: Request,
  res: Response,
  deps: SpacePromoteDeps,
  routineId: string
): Promise<void> {
  try {
    if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
      res.status(403).json({error: "Forbidden origin"});
      return;
    }
    const session = await resolveSession(req, deps);
    if (!session) {
      res.status(401).json({error: "Unauthorized"});
      return;
    }
    const routineSnap = await deps.db
      .doc(`users/${session.userId}/routines/${routineId}`)
      .get();
    if (!routineSnap.exists) {
      res.status(404).json({error: "Routine not found"});
      return;
    }
    const routine = routineSnap.data() as RoutineDoc;
    if (routine.linkedSpaceId) {
      res.status(200).json({
        alreadyLinked: true,
        spaceId: routine.linkedSpaceId,
      });
      return;
    }
    // Guard against proposing a duplicate Space for the subscriptions routine
    if (routine.title === SUBSCRIPTIONS_ROUTINE_TITLE) {
      const subRef = deps.db.doc(
        `users/${session.userId}/spaces/${SUBSCRIPTIONS_SPACE_ID}`
      );
      if ((await subRef.get()).exists) {
        await Promise.all([
          subRef.update({linkedRoutineId: routineId}),
          deps.db
            .doc(`users/${session.userId}/routines/${routineId}`)
            .update({linkedSpaceId: SUBSCRIPTIONS_SPACE_ID}),
        ]);
        res.status(200).json({
          alreadyLinked: true,
          spaceId: SUBSCRIPTIONS_SPACE_ID,
        });
        return;
      }
    }
    const proposal = await proposeSpaceSchemaFromRoutine(deps, routine);
    res.status(200).json(proposal);
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * POST /assistant/api/routines/:routineId/promote/confirm
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {SpacePromoteDeps} deps Dependencies.
 * @param {string} routineId Routine ID.
 */
export async function handlePromoteRoutineConfirm(
  req: Request,
  res: Response,
  deps: SpacePromoteDeps,
  routineId: string
): Promise<void> {
  try {
    if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
      res.status(403).json({error: "Forbidden origin"});
      return;
    }
    const session = await resolveSession(req, deps);
    if (!session) {
      res.status(401).json({error: "Unauthorized"});
      return;
    }
    const ctx: SpaceContext = {
      db: deps.db,
      userId: session.userId,
      nowMs: deps.nowMs,
    };
    const result = await promoteRoutineConfirm(ctx, routineId, req.body?.draft);
    if (!result.ok) {
      res.status(result.status).json({error: result.error});
      return;
    }
    res.status(201).json({
      spaceId: result.spaceId,
      alreadyLinked: Boolean(result.alreadyLinked),
    });
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}

/**
 * GET /assistant/api/spaces/families
 * Returns families the current user belongs to (for family_shared UI toggle).
 * @param {Request} req Request.
 * @param {Response} res Response.
 * @param {MagicLinkDeps} deps Dependencies.
 */
export async function handleListUserFamilies(
  req: Request,
  res: Response,
  deps: MagicLinkDeps & {db: Firestore}
): Promise<void> {
  try {
    const session = await resolveSession(req, deps);
    if (!session) {
      res.status(401).json({error: "Unauthorized"});
      return;
    }
    const snap = await deps.db
      .collection("families")
      .where("memberIds", "array-contains", session.userId)
      .get();
    const families = snap.docs.map((d) => ({
      familyId: d.id,
      name: String(d.data()?.name || "משפחה"),
    }));
    res.status(200).json({families});
  } catch (err) {
    res.status(500).json({error: sanitizeError(err)});
  }
}
