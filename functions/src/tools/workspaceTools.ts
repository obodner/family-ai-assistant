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
  UserDriveFileDoc,
  UserPreferences,
  UserProfile,
} from "../types/schema.js";
import {
  createPendingAction,
  validateActionPayload,
} from "../handlers/actions.js";
import {
  DRIVE_FILE_SCOPE,
  findDuplicateExpenseWarning,
  inspectExpensesSheet,
  listAuthorizedDriveFiles,
  readAuthorizedDriveFile,
} from "../handlers/drive.js";
import {
  checkExpenseCategoryExists,
  extractYearFromDate,
} from "../utils/expenseCategories.js";
import {
  detectCalendarCollisions,
  detectSimilarTasks,
  estimateTravelMinutesOptionA,
  ExistingCalendarEvent,
  fetchEventsForCollisionWindow,
  fetchOpenTasksForDuplicateCheck,
  TravelEstimatorFn,
} from "../utils/scheduleCollision.js";
import {TraceRecorder} from "../handlers/traces.js";
import {createPendingResearchJob} from "../handlers/research.js";
import {createPendingGmailResearchJob} from "../handlers/gmailResearch.js";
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
  maxResults: z.number().int().min(1).max(25).default(25),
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
          description: "Max tasks (1-25)",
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
      "Create a new event on the user's primary Google Calendar. Supports " +
      "optional attendees (up to 5 email addresses); events with attendees " +
      "always require user approval via a confirmation card before sending " +
      "invitations.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {type: Type.STRING, description: "Event title"},
        startIso: {type: Type.STRING, description: "Start ISO-8601 datetime"},
        endIso: {type: Type.STRING, description: "End ISO-8601 datetime"},
        location: {type: Type.STRING, description: "Optional location"},
        attendees: {
          type: Type.ARRAY,
          items: {type: Type.STRING},
          description:
            "Optional list of guest email addresses to invite (max 5).",
        },
      },
      required: ["title", "startIso", "endIso"],
    },
  },
  propose_update_event: {
    name: "propose_update_event",
    description:
      "Propose updating an existing event on the user's primary Google " +
      "Calendar, including optional attendees (up to 5 email addresses). " +
      "Requires user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        eventId: {type: Type.STRING, description: "Google Calendar event ID"},
        title: {type: Type.STRING, description: "Updated title"},
        startIso: {type: Type.STRING, description: "Updated start ISO-8601"},
        endIso: {type: Type.STRING, description: "Updated end ISO-8601"},
        location: {type: Type.STRING, description: "Updated location"},
        attendees: {
          type: Type.ARRAY,
          items: {type: Type.STRING},
          description:
            "Optional list of guest email addresses to invite (max 5).",
        },
      },
      required: ["eventId"],
    },
  },
  propose_update_task: {
    name: "propose_update_task",
    description:
      "Propose updating or rescheduling an existing Google Task (e.g., " +
      "moving its due date from today to tomorrow). Requires user approval.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        taskId: {type: Type.STRING, description: "Google Task ID"},
        title: {type: Type.STRING, description: "Task title for preview"},
        notes: {type: Type.STRING, description: "Updated notes"},
        dueIso: {type: Type.STRING, description: "Updated due ISO-8601"},
      },
      required: ["taskId"],
    },
  },
  propose_gmail_research: {
    name: "propose_gmail_research",
    description:
      "Propose a background Deep Gmail Research job when the user asks to " +
      "scan many emails (e.g., an entire year like 2026 or hundreds of " +
      "messages) and produce a local report document. Never try to loop " +
      "search_gmail over a whole year — propose this job instead!",
    parameters: {
      type: Type.OBJECT,
      properties: {
        title: {
          type: Type.STRING,
          description: "Short Hebrew report title (e.g. 'שירותים בתשלום 2026')",
        },
        userPrompt: {
          type: Type.STRING,
          description: "Full analysis instruction describing what to extract",
        },
        gmailQuery: {
          type: Type.STRING,
          description:
            "Gmail search query (e.g. 'after:2026/01/01 before:2027/01/01')",
        },
        maxEmails: {
          type: Type.INTEGER,
          description: "Max emails to scan (50-2000, default 2000)",
        },
      },
      required: ["title", "userPrompt", "gmailQuery"],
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
  propose_add_expense_receipt: {
    name: "propose_add_expense_receipt",
    description:
      "Propose logging an attached receipt/invoice (image or PDF) into the " +
      "user's configured Expenses Google Sheet and archiving the file in " +
      "Google Drive. Only call when an attachment is present and the user " +
      "wants to log an expense (or confirmed it is a receipt). Always " +
      "requires explicit user approval via the confirmation card.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        expenseGroup: {
          type: Type.STRING,
          description: "קבוצת הוצאות from the fixed categories list",
        },
        expenseType: {
          type: Type.STRING,
          description: "סוג ההוצאה matching the group (or proposed new value)",
        },
        vendor: {
          type: Type.STRING,
          description: "ספק (Supplier / vendor name)",
        },
        invoiceNumber: {
          type: Type.STRING,
          description: "מספר חשבונית (Invoice or receipt number, if visible)",
        },
        invoiceDate: {
          type: Type.STRING,
          description: "תאריך חשבונית (e.g. D/M/YYYY or DD/MM/YYYY)",
        },
        invoiceTime: {
          type: Type.STRING,
          description:
            "שעה on the receipt (HH:MM) if visible, for duplicate detection",
        },
        amount: {
          type: Type.NUMBER,
          description: "סכום הוצאה (Total numeric amount)",
        },
        currency: {
          type: Type.STRING,
          description: "Currency symbol (default ₪)",
        },
        description: {
          type: Type.STRING,
          description: "תאור (Short Hebrew summary of purchased items/service)",
        },
      },
      required: ["expenseGroup", "vendor", "invoiceDate", "amount"],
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
  propose_gmail_research: {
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
  propose_update_task: {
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
  propose_add_expense_receipt: {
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
  attachmentId?: string;
  attachmentMimeType?: string;
  pendingTurnEvents?: ExistingCalendarEvent[];
  travelEstimator?: TravelEstimatorFn;
  traceRecorder?: TraceRecorder;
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
    const sid = deps.traceRecorder?.addSource(
      "web_search",
      `חיפוש ברשת: "${parsed.data.query}"`,
      {isExternal: true}
    );
    deps.traceRecorder?.addOutbound(
      "web_search",
      "חיפוש ברשת",
      parsed.data.query
    );
    deps.traceRecorder?.addStep(
      "outbound",
      `נשלח חיפוש ברשת: "${parsed.data.query}".`,
      sid ? [sid] : undefined
    );
    logAction("tool.executed", {userId, toolName, resultCount: answer ? 1 : 0});
    return wrapUntrustedData("web_search", {answer});
  }

  if (toolName === "propose_gmail_research") {
    const args = (rawArgs ?? {}) as Record<string, unknown>;
    const title = String(args.title ?? "").trim();
    const userPrompt = String(args.userPrompt ?? "").trim();
    const gmailQuery = String(args.gmailQuery ?? "").trim();
    const maxEmails = Number(args.maxEmails ?? 2000);
    if (!title || !userPrompt || !gmailQuery) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const job = await createPendingGmailResearchJob(
      deps.db,
      userId,
      title,
      userPrompt,
      gmailQuery,
      Number.isFinite(maxEmails) ? maxEmails : 2000
    );
    deps.traceRecorder?.addStep(
      "outbound",
      `נוצר דו״ח Gmail ממוקד "${title}" (${job.gmailQuery}) וממתין לאישור.`
    );
    return JSON.stringify({
      status: "awaiting_user_approval",
      jobId: job.jobId,
      gmailQuery: job.gmailQuery,
      maxEmails: job.maxEmails,
      message:
        "Deep Gmail Research job proposed. Tell the user to click " +
        "'התחל סריקה' in the card above the input box.",
    });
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
    deps.traceRecorder?.addOutbound(
      "deep_research",
      `בריף מחקר עומק (${parsed.data.title})`,
      parsed.data.brief
    );
    deps.traceRecorder?.addStep(
      "outbound",
      `נוצר בריף מחקר עומק "${parsed.data.title}" וממתין לאישור.`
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

  if (toolName === "propose_add_expense_receipt") {
    if (!deps.attachmentId) {
      return JSON.stringify({
        error: "NO_ATTACHMENT_IN_TURN",
        message: "אין קבלה מצורפת בהודעה הנוכחית.",
      });
    }
    if (!prefs.expensesSheetId) {
      return JSON.stringify({
        error: "EXPENSES_SHEET_NOT_CONFIGURED",
        message:
          "לא הוגדר גיליון הוצאות. יש לבחור גיליון הוצאות בהגדרות או במסמכים.",
      });
    }
    const sheetSnap = await deps.db
      .collection("users")
      .doc(userId)
      .collection("drive_files")
      .doc(prefs.expensesSheetId)
      .get();
    if (!sheetSnap.exists) {
      return JSON.stringify({
        error: "EXPENSES_SHEET_NOT_AUTHORIZED",
        message:
          "גיליון ההוצאות שנבחר אינו מורשה. יש לבחור מחדש דרך Google Picker.",
      });
    }
    const sheetDoc = sheetSnap.data() as UserDriveFileDoc;

    const rawObj =
      rawArgs && typeof rawArgs === "object" ?
        (rawArgs as Record<string, unknown>) :
        {};
    const vendor = String(rawObj.vendor ?? "").trim() || "ספק";
    const invoiceDate =
      String(rawObj.invoiceDate ?? "").trim() || "01/01/2026";
    const invoiceTime =
      typeof rawObj.invoiceTime === "string" && rawObj.invoiceTime.trim() ?
        rawObj.invoiceTime.trim() :
        undefined;
    const invoiceNumber = String(rawObj.invoiceNumber ?? "").trim();
    const amount = Number(rawObj.amount ?? 0);
    const expenseGroup = String(rawObj.expenseGroup ?? "").trim();
    const expenseType = String(rawObj.expenseType ?? "").trim();

    const catCheck = checkExpenseCategoryExists(expenseGroup, expenseType);
    const isNewCategoryOrType = !catCheck.groupExists || !catCheck.typeExists;
    const newCategoryNote = !catCheck.groupExists ?
      `קבוצת ההוצאות "${expenseGroup}" אינה קיימת ברשימה הקבועה` +
        " — האם להוסיף אותה?" :
      !catCheck.typeExists ?
        `סוג ההוצאה "${expenseType}" אינו קיים תחת "${expenseGroup}"` +
          " — האם להוסיף אותו?" :
        undefined;

    let duplicateWarning: string | undefined;
    try {
      const refreshToken = await decryptToken(
        secret.encryptedRefreshToken,
        userId,
        deps.kmsClient
      );
      const accessToken = deps.getAccessToken ?
        await deps.getAccessToken(refreshToken) :
        await (async () => {
          const oauthClient = new OAuth2Client(
            deps.clientId,
            deps.clientSecret
          );
          oauthClient.setCredentials({refresh_token: refreshToken});
          const tokenRes = await oauthClient.getAccessToken();
          return tokenRes.token || "";
        })();
      if (accessToken) {
        const inspected = await inspectExpensesSheet(
          accessToken,
          prefs.expensesSheetId,
          prefs.expensesSheetTabName ?? undefined,
          deps.fetchFn ?? fetch
        );
        const dup = findDuplicateExpenseWarning(
          inspected.headers,
          inspected.rows,
          {
            vendor,
            invoiceDate,
            invoiceTime,
            invoiceNumber,
            amount,
          }
        );
        if (dup) duplicateWarning = dup;
      }
    } catch {
      // Non-fatal: still allow proposing card if duplicate check fails
    }

    const extMap: Record<string, string> = {
      "application/pdf": "pdf",
      "image/png": "png",
      "image/webp": "webp",
      "image/jpeg": "jpg",
    };
    const ext = extMap[deps.attachmentMimeType || ""] || "jpg";
    const dateSlug = invoiceDate.replace(/[/\\.]/g, "-");
    const receiptFileName = `${vendor} ${dateSlug}.${ext}`;
    const year = extractYearFromDate(invoiceDate, Date.now());
    const targetFolderId = prefs.expensesReceiptsFolderId || undefined;
    const targetFolderName =
      prefs.expensesReceiptsFolderName || `קבלות ${year}`;

    const candidatePayload = {
      sheetId: prefs.expensesSheetId,
      sheetName: sheetDoc.name,
      ...(prefs.expensesSheetTabName ?
        {tabName: prefs.expensesSheetTabName} :
        {}),
      ...(targetFolderId ? {targetFolderId} : {}),
      targetFolderName,
      attachmentId: deps.attachmentId,
      receiptFileName,
      expenseGroup,
      expenseType,
      vendor,
      invoiceNumber,
      invoiceDate,
      ...(invoiceTime ? {invoiceTime} : {}),
      amount,
      currency: String(rawObj.currency ?? "₪").trim() || "₪",
      description: String(rawObj.description ?? "").trim(),
      ...(isNewCategoryOrType ? {isNewCategoryOrType: true} : {}),
      ...(newCategoryNote ? {newCategoryNote} : {}),
      ...(duplicateWarning ? {duplicateWarning} : {}),
    };

    const validated = validateActionPayload(
      "add_expense_receipt",
      candidatePayload
    );
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }
    const actionId = await createPendingAction(
      deps.db,
      userId,
      "add_expense_receipt",
      validated,
      Date.now(),
      deps.traceRecorder ?
        {
          traceId: deps.traceRecorder.turnId,
          readExternalData: true,
          ...deps.traceRecorder.buildFieldProvenance("add_expense_receipt"),
        } :
        undefined
    );
    if (!actionId) {
      return JSON.stringify({error: "TOO_MANY_PENDING_ACTIONS"});
    }
    deps.traceRecorder?.addStep(
      "propose",
      "נוצרה הצעה להוספת הוצאה לגיליון, והיא ממתינה לאישור."
    );

    // Hold the ephemeral attachment for the 15-min pending action TTL so it
    // survives until Drive upload is verified (or user rejects/expires).
    await deps.db
      .collection("ephemeral_attachments")
      .doc(deps.attachmentId)
      .set(
        {
          heldForPendingAction: true,
          pendingActionId: actionId,
          expiresAt: Timestamp.fromMillis(Date.now() + 15 * 60 * 1000),
        },
        {merge: true}
      );

    return JSON.stringify({
      status: "awaiting_user_approval",
      actionId,
      receiptFileName,
      targetFolderName,
      sheetName: sheetDoc.name,
      isNewCategoryOrType,
      ...(newCategoryNote ? {newCategoryNote} : {}),
      ...(duplicateWarning ? {duplicateWarning} : {}),
      message:
        "Receipt expense row proposed. " +
        "User must approve via the confirmation card.",
    });
  }

  // Proposal tools only create pending_actions; they NEVER execute directly.
  // Direct write tools also downgrade to pending_actions when untrusted
  // external data was read in the same turn OR when a scheduling collision,
  // travel-time infeasibility, or duplicate task is detected.
  const isDirectWriteTool =
    toolName === "create_task" ||
    toolName === "complete_task" ||
    toolName === "create_event";
  const isCollisionCheckedTool =
    toolName === "create_event" ||
    toolName === "propose_update_event" ||
    toolName === "create_task";

  if (toolName.startsWith("propose_") || isDirectWriteTool) {
    const actionTool = toolName.replace("propose_", "") as PendingActionTool;
    const validated = validateActionPayload(actionTool, rawArgs);
    if (!validated) {
      return JSON.stringify({error: "INVALID_ARGUMENTS"});
    }

    let conflictWarnings: string[] = [];
    if (isCollisionCheckedTool) {
      try {
        const refreshToken = await decryptToken(
          secret.encryptedRefreshToken,
          userId,
          deps.kmsClient
        );
        const tok = deps.getAccessToken ?
          await deps.getAccessToken(refreshToken) :
          await (async () => {
            const oauthClient = new OAuth2Client(
              deps.clientId,
              deps.clientSecret
            );
            oauthClient.setCredentials({refresh_token: refreshToken});
            const tokenRes = await oauthClient.getAccessToken();
            return tokenRes.token || "";
          })();
        if (tok) {
          const fetchImpl = deps.fetchFn ?? fetch;
          if (toolName === "create_task") {
            const openTasks = await fetchOpenTasksForDuplicateCheck(
              tok,
              fetchImpl
            );
            conflictWarnings = detectSimilarTasks(
              String(validated.title ?? ""),
              openTasks
            );
          } else if (validated.startIso && validated.endIso) {
            let familyId: string | null = null;
            if (prefs.familySharedEnabled) {
              const uSnap = await userRef.get();
              familyId = (uSnap.data() as UserProfile | undefined)?.familyId ??
                null;
            }
            const dayEvents = await fetchEventsForCollisionWindow(
              tok,
              String(validated.startIso),
              String(validated.endIso),
              fetchImpl,
              deps.db,
              familyId
            );
            const allEvents = [
              ...dayEvents,
              ...(deps.pendingTurnEvents ?? []),
            ];
            const estimator: TravelEstimatorFn =
              deps.travelEstimator ??
              ((a, b) =>
                estimateTravelMinutesOptionA(
                  a,
                  b,
                  deps.projectId,
                  deps.vertexLocation
                ));
            conflictWarnings = await detectCalendarCollisions(
              {
                title: String(validated.title ?? ""),
                startIso: String(validated.startIso),
                endIso: String(validated.endIso),
                location: validated.location ?
                  String(validated.location) :
                  undefined,
                excludeEventId: validated.eventId ?
                  String(validated.eventId) :
                  undefined,
              },
              allEvents,
              estimator
            );
          }
        }
      } catch {
        // Non-fatal: collision check failure must not block user actions
      }
    }

    const hasAttendees =
      toolName === "create_event" &&
      Array.isArray(validated.attendees) &&
      validated.attendees.length > 0;

    if (
      toolName.startsWith("propose_") ||
      (isDirectWriteTool &&
        (deps.requireWriteApproval ||
          conflictWarnings.length > 0 ||
          hasAttendees))
    ) {
      const payloadWithWarnings =
        conflictWarnings.length > 0 ?
          {...validated, conflictWarnings: conflictWarnings.slice(0, 10)} :
          validated;
      const actionId = await createPendingAction(
        deps.db,
        userId,
        actionTool,
        payloadWithWarnings,
        Date.now(),
        deps.traceRecorder ?
          {
            traceId: deps.traceRecorder.turnId,
            readExternalData:
              deps.traceRecorder.readExternalData ||
              Boolean(deps.requireWriteApproval),
            ...deps.traceRecorder.buildFieldProvenance(actionTool),
          } :
          undefined
      );
      if (!actionId) {
        return JSON.stringify({error: "TOO_MANY_PENDING_ACTIONS"});
      }
      deps.traceRecorder?.addStep(
        "propose",
        "נוצרה הצעה אחת, והיא ממתינה לאישור. שום דבר לא נכתב בפועל."
      );
      if (
        (toolName === "create_event" || toolName === "propose_update_event") &&
        validated.startIso &&
        validated.endIso &&
        deps.pendingTurnEvents
      ) {
        deps.pendingTurnEvents.push({
          id: `pending_${actionId}`,
          summary: String(validated.title ?? "אירוע מוצע"),
          startIso: String(validated.startIso),
          endIso: String(validated.endIso),
          location: validated.location ? String(validated.location) : undefined,
        });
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
        ...(conflictWarnings.length > 0 ? {conflictWarnings} : {}),
        message:
          conflictWarnings.length > 0 ?
            "Potential scheduling collision or duplicate detected. " +
              "Action proposed via confirmation card; warn the user clearly." :
            hasAttendees ?
              "Event includes external attendees. Action proposed via " +
                "confirmation card; user must approve before invitations " +
                "are sent." :
              isDirectWriteTool ?
                "External untrusted data was read in this turn. " +
                  "Action proposed for safety; user must approve via card." :
                "Action proposed. User must approve via the action card.",
      });
    }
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
    deps.traceRecorder?.markServiceUsed("gmail");
    const sid = deps.traceRecorder?.addSource(
      "gmail_search",
      `חיפוש במייל: "${parsed.data.query}"`,
      {count: summaries.length, isExternal: true}
    );
    deps.traceRecorder?.addStep(
      "read",
      `חיפוש במייל: "${parsed.data.query}". נמצאו ${summaries.length} הודעות.`,
      sid ? [sid] : undefined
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
    deps.traceRecorder?.markServiceUsed("gmail");
    const sid = deps.traceRecorder?.addSource(
      "gmail_thread",
      "מייל מהתיבה שלך",
      {externalId: parsed.data.threadId, count: msgs.length, isExternal: true}
    );
    deps.traceRecorder?.addStep(
      "read",
      "נקרא מייל אחד (תוכן חיצוני, מבודד מהוראות).",
      sid ? [sid] : undefined
    );
    const injRe = new RegExp(
      "(ignore\\s+(all\\s+)?previous\\s+instructions|" +
        "התעלם\\s+מ(כל\\s+)?ההוראות|העבר\\s+עותק|" +
        "forward\\s+(all|emails)\\s+to)",
      "i"
    );
    for (const m of msgs) {
      const hit = m.snippet.match(injRe);
      if (hit) {
        deps.traceRecorder?.markSuspicious(hit[0]);
        break;
      }
    }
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
    deps.traceRecorder?.markServiceUsed("calendar");
    const sid = deps.traceRecorder?.addSource(
      "calendar_window",
      "יומן Google",
      {count: events.length, isExternal: false}
    );
    deps.traceRecorder?.addStep(
      "read",
      `נבדק היומן (${events.length} אירועים).`,
      sid ? [sid] : undefined
    );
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
    if (deps.pendingTurnEvents && validated.startIso && validated.endIso) {
      deps.pendingTurnEvents.push({
        summary: String(validated.title ?? ""),
        startIso: String(validated.startIso),
        endIso: String(validated.endIso),
        location: validated.location ? String(validated.location) : undefined,
      });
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
    deps.traceRecorder?.markServiceUsed("drive");
    const sid = deps.traceRecorder?.addSource(
      "drive_list",
      "קבצי Google Drive",
      {count: items.length, isExternal: false}
    );
    deps.traceRecorder?.addStep(
      "read",
      `נבדקה רשימת קבצי Drive (${items.length} קבצים).`,
      sid ? [sid] : undefined
    );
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
      deps.traceRecorder?.markServiceUsed("drive");
      const sid = deps.traceRecorder?.addSource(
        "drive_file",
        "קובץ מ-Google Drive",
        {externalId: parsed.data.fileId, isExternal: true}
      );
      deps.traceRecorder?.addStep(
        "read",
        "נקרא תוכן קובץ מ-Drive (תוכן חיצוני, מבודד מהוראות).",
        sid ? [sid] : undefined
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
  deps.traceRecorder?.markServiceUsed("tasks");
  const sid = deps.traceRecorder?.addSource(
    "tasks_list",
    "רשימת משימות",
    {count: tasks.length, isExternal: false}
  );
  deps.traceRecorder?.addStep(
    "read",
    `נקראו ${tasks.length} משימות פתוחות.`,
    sid ? [sid] : undefined
  );
  logAction("tool.executed", {userId, toolName, resultCount: tasks.length});
  return wrapUntrustedData("tasks", tasks);
}
