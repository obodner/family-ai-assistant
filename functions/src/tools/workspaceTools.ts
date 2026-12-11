import * as crypto from "crypto";
import {
  FunctionDeclaration,
  GoogleGenAI,
  ThinkingLevel,
  Type,
} from "@google/genai";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {OAuth2Client} from "google-auth-library";
import {z} from "zod";
import {
  CreateRoutinePayloadSchema,
  DriveFileIdSchema,
  GoogleOAuthSecret,
  PendingActionTool,
  ProposeResearchPayloadSchema,
  SaveDocumentPayloadSchema,
  SaveMemoryPayloadSchema,
  UserDocumentDoc,
  UserPreferences,
} from "../types/schema.js";
import {
  createPendingAction,
  validateActionPayload,
} from "../handlers/actions.js";
import {
  DRIVE_FILE_SCOPE,
  listAuthorizedDriveFiles,
  readAuthorizedDriveFile,
} from "../handlers/drive.js";
import {createPendingResearchJob} from "../handlers/research.js";
import {createUserRoutine} from "../handlers/routines.js";
import {
  containsSensitiveSecret,
  listUserMemories,
  MAX_USER_MEMORIES,
} from "../handlers/memories.js";
import {logAction} from "../utils/auditLog.js";
import {decryptToken, KmsClientLike} from "../utils/kms.js";
import {stripAllUrls, wrapUntrustedData} from "../utils/promptSafety.js";
import {sanitizeError} from "../utils/sanitize.js";

const MAX_BODY_CHARS = 1500;

export const SearchGmailArgsSchema = z.object({
  query: z.string().trim().min(1).max(200),
  maxResults: z.number().int().min(1).max(10).default(5),
});

export const ReadGmailThreadArgsSchema = z.object({
  threadId: z.string().regex(/^[a-zA-Z0-9_-]{4,64}$/),
});

export const ListCalendarEventsArgsSchema = z.object({
  timeMinIso: z.string().datetime(),
  timeMaxIso: z.string().datetime(),
  maxResults: z.number().int().min(1).max(10).default(10),
});

export const ListTasksArgsSchema = z.object({
  maxResults: z.number().int().min(1).max(10).default(10),
  showCompleted: z.boolean().default(false),
});

export const WebSearchArgsSchema = z.object({
  query: z.string().trim().min(2).max(200),
});

export const ReadDriveFileArgsSchema = z.object({
  fileId: DriveFileIdSchema,
});

const TOOL_DECLARATIONS: Record<string, FunctionDeclaration> = {
  search_gmail: {
    name: "search_gmail",
    description:
      "Search the user's Gmail messages (read-only) using a Gmail search " +
      "query such as 'from:school' or 'newer_than:7d'.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {type: Type.STRING, description: "Gmail search query"},
        maxResults: {
          type: Type.INTEGER,
          description: "Max results (1-10)",
        },
      },
      required: ["query"],
    },
  },
  read_gmail_thread: {
    name: "read_gmail_thread",
    description: "Read snippets/content of a specific Gmail thread by ID.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        threadId: {type: Type.STRING, description: "Gmail thread ID"},
      },
      required: ["threadId"],
    },
  },
  list_calendar_events: {
    name: "list_calendar_events",
    description:
      "List Google Calendar events (read-only) between two ISO-8601 " +
      "timestamps.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        timeMinIso: {
          type: Type.STRING,
          description: "Start ISO-8601 datetime",
        },
        timeMaxIso: {
          type: Type.STRING,
          description: "End ISO-8601 datetime",
        },
        maxResults: {
          type: Type.INTEGER,
          description: "Max events (1-10)",
        },
      },
      required: ["timeMinIso", "timeMaxIso"],
    },
  },
  list_tasks: {
    name: "list_tasks",
    description: "List the user's Google Tasks (read-only).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        maxResults: {
          type: Type.INTEGER,
          description: "Max tasks (1-10)",
        },
        showCompleted: {
          type: Type.BOOLEAN,
          description: "Include completed tasks",
        },
      },
    },
  },
  web_search: {
    name: "web_search",
    description:
      "Search the public web via Google Search for up-to-date facts, " +
      "weather, news, or general information.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {type: Type.STRING, description: "Public web search query"},
      },
      required: ["query"],
    },
  },
  create_task: {
    name: "create_task",
    description:
      "Create a new task directly in the user's @default Google Tasks list.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Task title"},
        notes: {type: Type.STRING, description: "Optional task notes"},
        dueIso: {type: Type.STRING, description: "Optional ISO-8601 due date"},
      },
      required: ["title"],
    },
  },
  complete_task: {
    name: "complete_task",
    description:
      "Mark an existing Google Task as completed directly.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        taskId: {type: Type.STRING, description: "Google Task ID"},
        title: {type: Type.STRING, description: "Task title for display"},
      },
      required: ["taskId"],
    },
  },
  create_event: {
    name: "create_event",
    description:
      "Create a new event directly on the user's primary Google Calendar " +
      "(no attendees).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Event title"},
        startIso: {type: Type.STRING, description: "Start ISO-8601 datetime"},
        endIso: {type: Type.STRING, description: "End ISO-8601 datetime"},
        location: {type: Type.STRING, description: "Optional location"},
      },
      required: ["title", "startIso", "endIso"],
    },
  },
  propose_update_event: {
    name: "propose_update_event",
    description:
      "Propose updating an existing event on the user's primary Google " +
      "Calendar (no attendees). Requires user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        eventId: {type: Type.STRING, description: "Google Calendar event ID"},
        title: {type: Type.STRING, description: "Updated title"},
        startIso: {type: Type.STRING, description: "Updated start ISO-8601"},
        endIso: {type: Type.STRING, description: "Updated end ISO-8601"},
        location: {type: Type.STRING, description: "Updated location"},
      },
      required: ["eventId"],
    },
  },
  propose_research_job: {
    name: "propose_research_job",
    description:
      "Propose an isolated deep research or trip-planning job after asking " +
      "clarifying questions. Saves a rich-text document upon user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Document title"},
        brief: {
          type: Type.STRING,
          description: "Focused research/trip brief (no private user data)",
        },
        docType: {
          type: Type.STRING,
          description: "One of: trip_plan, research, comparison",
        },
      },
      required: ["title", "brief"],
    },
  },
  save_document: {
    name: "save_document",
    description:
      "Save a plan, summary, or itinerary directly into the user's in-app " +
      "'Documents' (מסמכים) tab as a printable rich-text Markdown document.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Document title"},
        content: {
          type: Type.STRING,
          description: "Rich Markdown content (## headings, bullets, **bold**)",
        },
        docType: {
          type: Type.STRING,
          description: "One of: trip_plan, research, comparison",
        },
      },
      required: ["title", "content"],
    },
  },
  create_routine: {
    name: "create_routine",
    description:
      "Create a recurring scheduled routine for the user (daily, weekdays, " +
      "or weekly) using any prompt and allowed sources (gmail, calendar, " +
      "tasks, web_search). Always state the exact schedule and prompt back " +
      "to the user so they can review or adjust it.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Short routine title"},
        prompt: {
          type: Type.STRING,
          description: "Instruction to run on schedule",
        },
        days: {
          type: Type.ARRAY,
          items: {type: Type.INTEGER},
          description: "Weekdays 0=Sun..6=Sat (e.g. [0,1,2,3,4,5,6] daily)",
        },
        time: {type: Type.STRING, description: "24h HH:MM in Asia/Jerusalem"},
        allowedSources: {
          type: Type.ARRAY,
          items: {type: Type.STRING},
          description: "Subset of: gmail, calendar, tasks, web_search",
        },
        allowTaskProposals: {
          type: Type.BOOLEAN,
          description: "Allow suggesting up to 3 tasks per run",
        },
      },
      required: ["title", "prompt", "days", "time"],
    },
  },
  propose_memory: {
    name: "propose_memory",
    description:
      "Propose saving an explicit personal fact or preference requested by " +
      "the user (e.g. 'תזכור ש...'). Creates a confirmation card; never " +
      "saves silently. Do not pass secrets, passwords, or card numbers.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        text: {
          type: Type.STRING,
          description: "Concise personal fact or preference (1-300 chars)",
        },
      },
      required: ["text"],
    },
  },
  list_memories: {
    name: "list_memories",
    description:
      "List all explicit personal memories currently saved by the user.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  list_drive_files: {
    name: "list_drive_files",
    description:
      "List the Google Sheets, Docs, and Slides inside the user's " +
      "authorized 'TikTak AI Assistant' Drive workspace.",
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  read_drive_file: {
    name: "read_drive_file",
    description:
      "Read the text or spreadsheet values of an authorized Google Sheet, " +
      "Doc, or Slides file by its fileId (from list_drive_files).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileId: {type: Type.STRING, description: "Authorized Drive fileId"},
      },
      required: ["fileId"],
    },
  },
  propose_create_drive_file: {
    name: "propose_create_drive_file",
    description:
      "Propose creating a new Google Sheet, Doc, or Slides presentation " +
      "inside the user's 'TikTak AI Assistant' folder. Requires explicit " +
      "user approval via the confirmation card before writing.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Title of the new file"},
        fileType: {
          type: Type.STRING,
          enum: ["sheet", "doc", "slides"],
          description: "Google Workspace file type",
        },
        initialContent: {
          type: Type.STRING,
          description: "Optional initial text content (for doc or slides)",
        },
        initialRows: {
          type: Type.ARRAY,
          items: {type: Type.ARRAY, items: {type: Type.STRING}},
          description:
            "Optional initial rows for a Google Sheet (array of string rows)",
        },
      },
      required: ["title", "fileType"],
    },
  },
  propose_update_drive_file: {
    name: "propose_update_drive_file",
    description:
      "Propose editing an existing authorized Google Sheet, Doc, or Slides " +
      "file. Always requires explicit user approval via the confirmation " +
      "card before writing to Google Drive.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        fileId: {type: Type.STRING, description: "Authorized Drive fileId"},
        fileName: {type: Type.STRING, description: "File title for preview"},
        fileType: {
          type: Type.STRING,
          enum: ["sheet", "doc", "slides"],
          description: "File type",
        },
        operation: {
          type: Type.STRING,
          enum: ["append_rows", "update_range", "append_text", "add_slide"],
          description:
            "append_rows/update_range for sheet, append_text for doc, " +
            "add_slide for slides",
        },
        range: {
          type: Type.STRING,
          description: "A1 range for sheet operations (e.g. 'Sheet1!A1')",
        },
        rows: {
          type: Type.ARRAY,
          items: {type: Type.ARRAY, items: {type: Type.STRING}},
          description: "Rows to append or write for sheet operations",
        },
        text: {
          type: Type.STRING,
          description: "Text to append to a Doc or body text for a new Slide",
        },
        slideTitle: {
          type: Type.STRING,
          description: "Title for a newly added Slide",
        },
      },
      required: ["fileId", "fileType", "operation"],
    },
  },
};

const TOOL_REQUIREMENTS: Record<
  string,
  {
    service: "gmail" | "calendar" | "tasks" | "drive";
    minLevel: "read" | "act";
    allowedScopes: string[];
  }
> = {
  search_gmail: {
    service: "gmail",
    minLevel: "read",
    allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  },
  read_gmail_thread: {
    service: "gmail",
    minLevel: "read",
    allowedScopes: ["https://www.googleapis.com/auth/gmail.readonly"],
  },
  list_calendar_events: {
    service: "calendar",
    minLevel: "read",
    allowedScopes: [
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
  },
  list_tasks: {
    service: "tasks",
    minLevel: "read",
    allowedScopes: [
      "https://www.googleapis.com/auth/tasks.readonly",
      "https://www.googleapis.com/auth/tasks",
    ],
  },
  create_task: {
    service: "tasks",
    minLevel: "act",
    allowedScopes: ["https://www.googleapis.com/auth/tasks"],
  },
  complete_task: {
    service: "tasks",
    minLevel: "act",
    allowedScopes: ["https://www.googleapis.com/auth/tasks"],
  },
  create_event: {
    service: "calendar",
    minLevel: "act",
    allowedScopes: ["https://www.googleapis.com/auth/calendar.events"],
  },
  propose_update_event: {
    service: "calendar",
    minLevel: "act",
    allowedScopes: ["https://www.googleapis.com/auth/calendar.events"],
  },
  list_drive_files: {
    service: "drive",
    minLevel: "read",
    allowedScopes: [DRIVE_FILE_SCOPE],
  },
  read_drive_file: {
    service: "drive",
    minLevel: "read",
    allowedScopes: [DRIVE_FILE_SCOPE],
  },
  propose_create_drive_file: {
    service: "drive",
    minLevel: "act",
    allowedScopes: [DRIVE_FILE_SCOPE],
  },
  propose_update_drive_file: {
    service: "drive",
    minLevel: "act",
    allowedScopes: [DRIVE_FILE_SCOPE],
  },
};

/**
 * Checks if user's preference level satisfies the tool's minimum level.
 * @param {Partial<UserPreferences>} prefs User preferences.
 * @param {"gmail" | "calendar" | "tasks" | "drive"} service Target service.
 * @param {"read" | "act"} minLevel Required level.
 * @return {boolean} True if enabled at or above minLevel.
 */
function hasServiceLevel(
  prefs: Partial<UserPreferences>,
  service: "gmail" | "calendar" | "tasks" | "drive",
  minLevel: "read" | "act"
): boolean {
  if (service === "gmail") {
    const lvl = prefs.gmailLevel ?? (prefs.gmailEnabled ? "read" : "off");
    return minLevel === "read" && lvl === "read";
  }
  if (service === "calendar") {
    const lvl = prefs.calendarLevel ?? (prefs.calendarEnabled ? "read" : "off");
    return minLevel === "act" ? lvl === "act" : lvl === "read" || lvl === "act";
  }
  if (service === "drive") {
    const lvl = prefs.driveLevel ?? (prefs.driveEnabled ? "read" : "off");
    return minLevel === "act" ? lvl === "act" : lvl === "read" || lvl === "act";
  }
  const lvl = prefs.tasksLevel ?? (prefs.tasksEnabled ? "read" : "off");
  return minLevel === "act" ? lvl === "act" : lvl === "read" || lvl === "act";
}

/**
 * Layer 1 Authorization: Returns FunctionDeclarations strictly enabled by
 * both user permission levels and granted non-expired OAuth scopes.
 *
 * @param {Partial<UserPreferences>} prefs User preference levels.
 * @param {GoogleOAuthSecret | null} secret Stored OAuth secret metadata.
 * @return {FunctionDeclaration[]} Authorized tool declarations.
 */
export function getBoundTools(
  prefs: Partial<UserPreferences>,
  secret: GoogleOAuthSecret | null
): FunctionDeclaration[] {
  const bound: FunctionDeclaration[] = [
    TOOL_DECLARATIONS.web_search,
    TOOL_DECLARATIONS.propose_research_job,
    TOOL_DECLARATIONS.save_document,
    TOOL_DECLARATIONS.create_routine,
    ...(prefs.memoryEnabled !== false ?
      [TOOL_DECLARATIONS.propose_memory, TOOL_DECLARATIONS.list_memories] :
      []),
  ];
  if (!secret || secret.needsReconnect || !secret.encryptedRefreshToken) {
    return bound;
  }
  const scopes = new Set<string>(secret.scopes);

  for (const [toolName, req] of Object.entries(TOOL_REQUIREMENTS)) {
    const levelOk = hasServiceLevel(prefs, req.service, req.minLevel);
    const scopeOk = req.allowedScopes.some((s) => scopes.has(s));
    if (levelOk && scopeOk) {
      bound.push(TOOL_DECLARATIONS[toolName]);
    }
  }
  return bound;
}

export interface WorkspaceToolDeps {
  db: Firestore;
  clientId: string;
  clientSecret: string;
  projectId?: string;
  vertexLocation?: string;
  vertexModel?: string;
  kmsClient?: KmsClientLike;
  fetchFn?: typeof fetch;
  getAccessToken?: (refreshToken: string) => Promise<string>;
  runWebSearch?: (query: string) => Promise<string>;
  blockRoutineCreation?: boolean;
  requireWriteApproval?: boolean;
}

/**
 * Checks whether an error from Google OAuth/API is a permanent invalid_grant.
 * @param {unknown} err Thrown error.
 * @return {boolean} True if refresh token is permanently invalid/revoked.
 */
function isInvalidGrantError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  const msg = err.message.toLowerCase();
  return msg.includes("invalid_grant") ||
    msg.includes("token has been revoked");
}

/**
 * Layer 2 Authorization + Execution: Re-verifies preferences and scopes in
 * Firestore, validates args with zod, decrypts refresh_token per-request via
 * KMS AAD, calls Google Workspace read-only REST APIs, and wraps output in
 * escaped <external_untrusted_data>.
 *
 * @param {WorkspaceToolDeps} deps Tool dependencies.
 * @param {string} userId Verified userId.
 * @param {string} toolName Requested tool name.
 * @param {unknown} rawArgs Raw model-supplied arguments.
 * @return {Promise<string>} Wrapped tool output or error JSON string.
 */
export async function executeWorkspaceTool(
  deps: WorkspaceToolDeps,
  userId: string,
  toolName: string,
  rawArgs: unknown
): Promise<string> {
  if (toolName === "web_search") {
    const parsed = WebSearchArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    let answer = "";
    if (deps.runWebSearch) {
      answer = await deps.runWebSearch(parsed.data.query);
    } else {
      const ai = new GoogleGenAI({
        vertexai: true,
        project:
          deps.projectId || process.env.GCLOUD_PROJECT || "familyai-assistant",
        location: deps.vertexLocation || process.env.VERTEX_LOCATION || "eu",
      });
      const primaryModel =
        process.env.VERTEX_SEARCH_MODEL_ID || "gemini-3.8-flash";
      const fallbackModel =
        deps.vertexModel ||
        process.env.VERTEX_MODEL_ID ||
        "gemini-4-hydrogen";
      try {
        const res = await ai.models.generateContent({
          model: primaryModel,
          contents: parsed.data.query,
          config: {
            maxOutputTokens: 512,
            ...(primaryModel.includes("flash") ?
              {thinkingConfig: {thinkingLevel: ThinkingLevel.LOW}} :
              {}),
            tools: [{googleSearch: {}}],
          },
        });
        answer = (res.text ?? "").slice(0, MAX_BODY_CHARS);
      } catch (err) {
        const status = (err as {status?: number}).status;
        if (status === 429 || status === 404 || status === 503) {
          await new Promise((r) => setTimeout(r, 1500));
          const res = await ai.models.generateContent({
            model: fallbackModel,
            contents: parsed.data.query,
            config: {
              maxOutputTokens: 512,
              tools: [{googleSearch: {}}],
            },
          });
          answer = (res.text ?? "").slice(0, MAX_BODY_CHARS);
        } else {
          throw err;
        }
      }
    }
    logAction("tool.executed", {userId, toolName, resultCount: answer ? 1 : 0});
    return wrapUntrustedData("web_search", {answer});
  }

  if (toolName === "propose_research_job") {
    const parsed = ProposeResearchPayloadSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const jobId = await createPendingResearchJob(
      deps.db,
      userId,
      parsed.data.title,
      parsed.data.brief,
      parsed.data.docType
    );
    return JSON.stringify({
      status: "awaiting_user_approval",
      jobId,
      message: "Research brief proposed. User must click Start Research.",
    });
  }

  if (toolName === "save_document") {
    const parsed = SaveDocumentPayloadSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const now = Timestamp.now();
    const docId = crypto.randomUUID();
    const docData: UserDocumentDoc = {
      title: parsed.data.title,
      docType: parsed.data.docType,
      content: stripAllUrls(parsed.data.content),
      sources: [],
      createdAt: now,
      updatedAt: now,
    };
    await deps.db
      .collection("users")
      .doc(userId)
      .collection("documents")
      .doc(docId)
      .set(docData);
    logAction("document.updated", {userId, docId});
    return JSON.stringify({
      status: "saved",
      docId,
      message: "Saved to the user's in-app Documents (מסמכים) tab.",
    });
  }

  if (toolName === "list_memories") {
    const items = await listUserMemories(deps.db, userId);
    return JSON.stringify({memories: items.map((m) => m.text)});
  }

  if (toolName === "propose_memory") {
    if (deps.blockRoutineCreation) {
      logAction("tool.blocked", {
        userId,
        toolName,
        reason: "external_untrusted_data_in_turn",
      }, "warn");
      return JSON.stringify({error: "BLOCKED_AFTER_EXTERNAL_DATA"});
    }
    const parsed = SaveMemoryPayloadSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    if (containsSensitiveSecret(parsed.data.text)) {
      return JSON.stringify({error: "SECRET_BLOCKED"});
    }
    const existing = await listUserMemories(deps.db, userId);
    if (existing.length >= MAX_USER_MEMORIES) {
      return JSON.stringify({error: "MAX_MEMORIES_REACHED"});
    }
    const actionId = await createPendingAction(
      deps.db,
      userId,
      "save_memory",
      parsed.data
    );
    if (!actionId) {
      return JSON.stringify({error: "TOO_MANY_PENDING_ACTIONS"});
    }
    logAction("memory.proposed", {userId, actionId});
    return JSON.stringify({
      status: "awaiting_user_approval",
      actionId,
      message: "Memory proposal created. User must confirm.",
    });
  }

  if (toolName === "create_routine") {
    if (deps.blockRoutineCreation) {
      logAction("tool.blocked", {
        userId,
        toolName,
        reason: "external_untrusted_data_in_turn",
      }, "warn");
      return JSON.stringify({error: "BLOCKED_AFTER_EXTERNAL_DATA"});
    }
    const parsed = CreateRoutinePayloadSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const created = await createUserRoutine(deps.db, userId, parsed.data);
    if (!created) {
      return JSON.stringify({error: "MAX_ROUTINES_REACHED"});
    }
    return JSON.stringify({
      status: "created",
      routineId: created.routineId,
      ...parsed.data,
    });
  }

  const req = TOOL_REQUIREMENTS[toolName];
  if (!req) {
    logAction("tool.blocked", {
      userId,
      toolName,
      reason: "unknown_tool",
    }, "warn");
    return JSON.stringify({error: "TOOL_NOT_AUTHORIZED"});
  }

  const userRef = deps.db.collection("users").doc(userId);
  const [prefSnap, secretSnap] = await Promise.all([
    userRef.collection("config").doc("preferences").get(),
    userRef.collection("secrets").doc("google_oauth").get(),
  ]);

  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const secret = secretSnap.exists ?
    (secretSnap.data() as GoogleOAuthSecret) :
    null;

  const levelOk = hasServiceLevel(prefs, req.service, req.minLevel);
  const scopeOk = Boolean(
    secret && req.allowedScopes.some((s) => secret.scopes.includes(s as never))
  );

  if (!secret || secret.needsReconnect || !levelOk || !scopeOk) {
    logAction("tool.blocked", {
      userId,
      toolName,
      reason: "pref_or_scope_denied",
    }, "warn");
    return JSON.stringify({error: "TOOL_NOT_AUTHORIZED"});
  }

  // Proposal tools only create pending_actions; they NEVER execute directly.
  // Direct write tools also downgrade to pending_actions when untrusted
  // external data (Gmail, web search, attachments) was read in the same turn.
  const isDirectWriteTool =
    toolName === "create_task" ||
    toolName === "complete_task" ||
    toolName === "create_event";
  if (
    toolName.startsWith("propose_") ||
    (isDirectWriteTool && deps.requireWriteApproval)
  ) {
    const actionTool = toolName.replace("propose_", "") as PendingActionTool;
    const validated = validateActionPayload(actionTool, rawArgs);
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const actionId = await createPendingAction(
      deps.db,
      userId,
      actionTool,
      validated
    );
    if (!actionId) {
      return JSON.stringify({error: "TOO_MANY_PENDING_ACTIONS"});
    }
    if (isDirectWriteTool && deps.requireWriteApproval) {
      logAction("tool.blocked", {
        userId,
        toolName,
        reason: "untrusted_data_requires_approval",
      }, "warn");
    }
    return JSON.stringify({
      status: "awaiting_user_approval",
      actionId,
      message: isDirectWriteTool ?
        "External untrusted data was read in this turn. Action proposed " +
          "for safety; user must approve via the action card." :
        "Action proposed. User must approve via the action card.",
    });
  }

  let accessToken = "";
  try {
    const refreshToken = await decryptToken(
      secret.encryptedRefreshToken,
      userId,
      deps.kmsClient
    );
    if (deps.getAccessToken) {
      accessToken = await deps.getAccessToken(refreshToken);
    } else {
      const oauthClient = new OAuth2Client(deps.clientId, deps.clientSecret);
      oauthClient.setCredentials({refresh_token: refreshToken});
      const tokenRes = await oauthClient.getAccessToken();
      accessToken = tokenRes.token || "";
    }
    if (!accessToken) {
      throw new Error("Empty access token");
    }
  } catch (err) {
    if (isInvalidGrantError(err)) {
      await userRef
        .collection("secrets")
        .doc("google_oauth")
        .set({needsReconnect: true}, {merge: true});
      logAction("oauth.token_expired", {userId}, "warn");
      return JSON.stringify({error: "NEEDS_RECONNECT"});
    }
    logAction("tool.blocked", {
      userId,
      toolName,
      reason: "token_refresh_transient_error",
    }, "warn");
    return JSON.stringify({
      error: "TEMPORARY_ERROR",
      detail: sanitizeError(err).name,
    });
  }

  const fetchImpl = deps.fetchFn ?? fetch;
  const authHeader = {Authorization: `Bearer ${accessToken}`};

  if (toolName === "search_gmail") {
    const parsed = SearchGmailArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const url =
      "https://gmail.googleapis.com/gmail/v1/users/me/messages?" +
      `q=${encodeURIComponent(parsed.data.query)}` +
      `&maxResults=${parsed.data.maxResults}`;
    const listRes = await fetchImpl(url, {headers: authHeader});
    if (!listRes.ok) {
      return JSON.stringify({error: `GMAIL_HTTP_${listRes.status}`});
    }
    const listData = (await listRes.json()) as {
      messages?: Array<{id: string; threadId: string}>;
    };
    const items = (listData.messages ?? []).slice(0, parsed.data.maxResults);
    const summaries = await Promise.all(
      items.map(async (m) => {
        const msgUrl =
          `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}` +
          "?format=metadata&metadataHeaders=Subject&metadataHeaders=From" +
          "&metadataHeaders=Date";
        const r = await fetchImpl(msgUrl, {headers: authHeader});
        if (!r.ok) return {id: m.id, threadId: m.threadId};
        const d = (await r.json()) as {
          snippet?: string;
          payload?: {headers?: Array<{name: string; value: string}>};
        };
        const hdrs = Object.fromEntries(
          (d.payload?.headers ?? []).map((h) => [h.name, h.value])
        );
        return {
          id: m.id,
          threadId: m.threadId,
          from: hdrs.From ?? "",
          subject: hdrs.Subject ?? "",
          date: hdrs.Date ?? "",
          snippet: (d.snippet ?? "").slice(0, 300),
        };
      })
    );
    logAction("tool.executed", {
      userId,
      toolName,
      resultCount: summaries.length,
    });
    return wrapUntrustedData("gmail", summaries);
  }

  if (toolName === "read_gmail_thread") {
    const parsed = ReadGmailThreadArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const url =
      "https://gmail.googleapis.com/gmail/v1/users/me/threads/" +
      `${parsed.data.threadId}?format=full`;
    const r = await fetchImpl(url, {headers: authHeader});
    if (!r.ok) {
      return JSON.stringify({error: `GMAIL_HTTP_${r.status}`});
    }
    const d = (await r.json()) as {
      messages?: Array<{id: string; snippet?: string}>;
    };
    const msgs = (d.messages ?? []).slice(0, 5).map((m) => ({
      id: m.id,
      snippet: (m.snippet ?? "").slice(0, MAX_BODY_CHARS),
    }));
    logAction("tool.executed", {userId, toolName, resultCount: msgs.length});
    return wrapUntrustedData("gmail", msgs);
  }

  if (toolName === "list_calendar_events") {
    const parsed = ListCalendarEventsArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const url =
      "https://www.googleapis.com/calendar/v3/calendars/primary/events?" +
      `timeMin=${encodeURIComponent(parsed.data.timeMinIso)}` +
      `&timeMax=${encodeURIComponent(parsed.data.timeMaxIso)}` +
      `&maxResults=${parsed.data.maxResults}` +
      "&singleEvents=true&orderBy=startTime";
    const r = await fetchImpl(url, {headers: authHeader});
    if (!r.ok) {
      return JSON.stringify({error: `CALENDAR_HTTP_${r.status}`});
    }
    const d = (await r.json()) as {
      items?: Array<{
        summary?: string;
        description?: string;
        start?: {dateTime?: string; date?: string};
        end?: {dateTime?: string; date?: string};
      }>;
    };
    const events = (d.items ?? [])
      .slice(0, parsed.data.maxResults)
      .map((e) => ({
        summary: (e.summary ?? "").slice(0, 200),
        description: (e.description ?? "").slice(0, 500),
        start: e.start?.dateTime ?? e.start?.date ?? "",
        end: e.end?.dateTime ?? e.end?.date ?? "",
      }));
    logAction("tool.executed", {userId, toolName, resultCount: events.length});
    return wrapUntrustedData("calendar", events);
  }

  if (toolName === "create_task") {
    const validated = validateActionPayload("create_task", rawArgs);
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const r = await fetchImpl(
      "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks",
      {
        method: "POST",
        headers: {
          ...authHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          title: validated.title,
          ...(validated.notes ? {notes: validated.notes} : {}),
          ...(validated.dueIso ? {due: validated.dueIso} : {}),
        }),
      }
    );
    if (!r.ok) {
      return JSON.stringify({error: `TASKS_HTTP_${r.status}`});
    }
    logAction("tool.executed", {userId, toolName});
    return JSON.stringify({
      status: "executed",
      message: `המשימה "${String(validated.title)}" נוספה בהצלחה.`,
    });
  }

  if (toolName === "complete_task") {
    const validated = validateActionPayload("complete_task", rawArgs);
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const taskId = encodeURIComponent(String(validated.taskId));
    const r = await fetchImpl(
      `https://tasks.googleapis.com/tasks/v1/lists/@default/tasks/${taskId}`,
      {
        method: "PATCH",
        headers: {
          ...authHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({status: "completed"}),
      }
    );
    if (!r.ok) {
      return JSON.stringify({error: `TASKS_HTTP_${r.status}`});
    }
    logAction("tool.executed", {userId, toolName});
    return JSON.stringify({
      status: "executed",
      message: "המשימה סומנה כהושלמה.",
    });
  }

  if (toolName === "create_event") {
    const validated = validateActionPayload("create_event", rawArgs);
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const r = await fetchImpl(
      "https://www.googleapis.com/calendar/v3/calendars/primary/events",
      {
        method: "POST",
        headers: {
          ...authHeader,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          summary: validated.title,
          start: {dateTime: validated.startIso, timeZone: "Asia/Jerusalem"},
          end: {dateTime: validated.endIso, timeZone: "Asia/Jerusalem"},
          ...(validated.location ? {location: validated.location} : {}),
        }),
      }
    );
    if (!r.ok) {
      return JSON.stringify({error: `CALENDAR_HTTP_${r.status}`});
    }
    logAction("tool.executed", {userId, toolName});
    return JSON.stringify({
      status: "executed",
      message: `האירוע "${String(validated.title)}" נוסף ליומן.`,
    });
  }

  if (toolName === "list_drive_files") {
    const files = await listAuthorizedDriveFiles(deps.db, userId);
    const items = files.map((f) => ({
      fileId: f.fileId,
      name: f.name,
      fileType: f.fileType,
      modifiedTime: f.modifiedTime,
      webViewLink: f.webViewLink,
    }));
    logAction("tool.executed", {userId, toolName, resultCount: items.length});
    return wrapUntrustedData("gdrive", items);
  }

  if (toolName === "read_drive_file") {
    const parsed = ReadDriveFileArgsSchema.safeParse(rawArgs);
    if (!parsed.success) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    try {
      const data = await readAuthorizedDriveFile(
        deps.db,
        userId,
        parsed.data.fileId,
        accessToken,
        fetchImpl
      );
      logAction("tool.executed", {userId, toolName});
      return wrapUntrustedData("gdrive", data);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "DRIVE_READ_ERROR";
      logAction("tool.error", {userId, toolName, reason: msg}, "warn");
      return JSON.stringify({error: msg});
    }
  }

  // list_tasks
  const parsed = ListTasksArgsSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return JSON.stringify({error: "INVALID_ARGUMENTS"});
  }
  const url =
    "https://tasks.googleapis.com/tasks/v1/lists/@default/tasks?" +
    `maxResults=${parsed.data.maxResults}` +
    `&showCompleted=${parsed.data.showCompleted}`;
  const r = await fetchImpl(url, {headers: authHeader});
  if (!r.ok) {
    return JSON.stringify({error: `TASKS_HTTP_${r.status}`});
  }
  const d = (await r.json()) as {
    items?: Array<{
      id?: string;
      title?: string;
      notes?: string;
      status?: string;
      due?: string;
    }>;
  };
  const tasks = (d.items ?? []).slice(0, parsed.data.maxResults).map((t) => ({
    id: t.id ?? "",
    title: (t.title ?? "").slice(0, 200),
    notes: (t.notes ?? "").slice(0, 500),
    status: t.status ?? "",
    due: t.due ?? "",
  }));
  logAction("tool.executed", {userId, toolName, resultCount: tasks.length});
  return wrapUntrustedData("tasks", tasks);
}
