import {Timestamp} from "firebase-admin/firestore";
import {z} from "zod";

/**
 * Strictly allowed Google OAuth scopes.
 * Broad Drive scopes (drive, drive.readonly) and Gmail writes are forbidden.
 */
export const ALLOWED_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/tasks.readonly",
  "https://www.googleapis.com/auth/tasks",
  "https://www.googleapis.com/auth/drive.file",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "openid",
  "email",
  "profile",
] as const;

export const OAUTH_IDENTITY_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
] as const;

export const OAUTH_REQUEST_SCOPES = [
  ...OAUTH_IDENTITY_SCOPES,
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/tasks.readonly",
] as const;

export const AllowedOAuthScopeSchema = z.enum(ALLOWED_OAUTH_SCOPES);
export type AllowedOAuthScope = z.infer<typeof AllowedOAuthScopeSchema>;

/** E.164 phone number format (e.g., +972501234567). */
export const PhoneE164Schema = z
  .string()
  .regex(/^\+[1-9]\d{6,14}$/, "Must be a valid E.164 phone number");

export const UserRoleSchema = z.enum(["admin", "member"]);
export type UserRole = z.infer<typeof UserRoleSchema>;

export const UserGenderSchema = z.enum(["male", "female"]);
export type UserGender = z.infer<typeof UserGenderSchema>;

/**
 * Firestore document: users/{userId}
 */
export interface UserProfile {
  phoneE164: string;
  displayName: string;
  familyId: string | null;
  role: UserRole;
  expectedEmail?: string | null;
  gender?: UserGender | null;
  createdAt: Timestamp;
}

export const UserProfileSchema = z.object({
  phoneE164: PhoneE164Schema,
  displayName: z.string().min(1).max(100),
  familyId: z.string().min(1).nullable(),
  role: UserRoleSchema,
  expectedEmail: z.string().email().nullable().optional(),
  gender: UserGenderSchema.nullable().optional(),
  createdAt: z.instanceof(Timestamp),
});

export const ReadOnlyLevelSchema = z.enum(["off", "read"]);
export type ReadOnlyLevel = z.infer<typeof ReadOnlyLevelSchema>;

export const ReadActLevelSchema = z.enum(["off", "read", "act"]);
export type ReadActLevel = z.infer<typeof ReadActLevelSchema>;

export const ChatRetentionDaysSchema = z.union([
  z.literal(0),
  z.literal(7),
  z.literal(30),
  z.literal(90),
]);
export type ChatRetentionDays = z.infer<typeof ChatRetentionDaysSchema>;

export type ReceiptRoutineFrequency = "daily" | "weekly" | "monthly";
export const ReceiptRoutineFrequencySchema = z.enum([
  "daily",
  "weekly",
  "monthly",
]);

/**
 * Firestore document: users/{userId}/config/preferences
 */
export interface UserPreferences {
  gmailEnabled: boolean;
  calendarEnabled: boolean;
  tasksEnabled: boolean;
  driveEnabled?: boolean;
  gmailLevel?: ReadOnlyLevel;
  calendarLevel?: ReadActLevel;
  tasksLevel?: ReadActLevel;
  driveLevel?: ReadActLevel;
  driveWorkspaceFolderId?: string;
  expensesSheetId?: string | null;
  expensesSheetName?: string | null;
  expensesSheetTabName?: string | null;
  expensesReceiptsFolderId?: string | null;
  expensesReceiptsFolderName?: string | null;
  receiptRoutineEnabled?: boolean;
  receiptRoutineFrequency?: ReceiptRoutineFrequency;
  receiptRoutineDay?: number | null;
  receiptRoutineTime?: string;
  receiptSourceFolderId?: string | null;
  receiptSourceFolderName?: string | null;
  receiptLastSyncMs?: number | null;
  watchdogEnabled?: boolean;
  watchdogDriftPct?: number;
  watchdogDriftAbs?: number;
  watchdogVatRate?: number;
  voiceEnabled?: boolean;
  memoryEnabled?: boolean;
  blackBoxEnabled?: boolean;
  chatRetentionDays?: ChatRetentionDays;
  familySharedEnabled: boolean;
  systemPromptCustom?: string;
}

export const UserPreferencesSchema = z.object({
  gmailEnabled: z.boolean().default(false),
  calendarEnabled: z.boolean().default(false),
  tasksEnabled: z.boolean().default(false),
  driveEnabled: z.boolean().default(false),
  gmailLevel: ReadOnlyLevelSchema.optional(),
  calendarLevel: ReadActLevelSchema.optional(),
  tasksLevel: ReadActLevelSchema.optional(),
  driveLevel: ReadActLevelSchema.optional(),
  driveWorkspaceFolderId: z.string().min(5).max(128).optional(),
  expensesSheetId: z.string().min(5).max(128).nullable().optional(),
  expensesSheetName: z.string().max(150).nullable().optional(),
  expensesSheetTabName: z.string().max(100).nullable().optional(),
  expensesReceiptsFolderId: z.string().min(5).max(128).nullable().optional(),
  expensesReceiptsFolderName: z.string().max(150).nullable().optional(),
  receiptRoutineEnabled: z.boolean().optional(),
  receiptRoutineFrequency: ReceiptRoutineFrequencySchema.optional(),
  receiptRoutineDay: z.number().int().min(0).max(28).nullable().optional(),
  receiptRoutineTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  receiptSourceFolderId: z.string().min(5).max(128).nullable().optional(),
  receiptSourceFolderName: z.string().max(150).nullable().optional(),
  receiptLastSyncMs: z.number().int().nonnegative().nullable().optional(),
  watchdogEnabled: z.boolean().optional(),
  watchdogDriftPct: z.number().min(0.5).max(50).optional(),
  watchdogDriftAbs: z.number().min(0).max(10_000).optional(),
  watchdogVatRate: z.number().min(0).max(0.5).optional(),
  voiceEnabled: z.boolean().default(true),
  memoryEnabled: z.boolean().default(true),
  blackBoxEnabled: z.boolean().default(true),
  chatRetentionDays: ChatRetentionDaysSchema.default(90),
  familySharedEnabled: z.boolean().default(false),
  systemPromptCustom: z.string().max(1000).optional(),
});

/**
 * Firestore document: users/{userId}/secrets/google_oauth
 * Backend Admin SDK only.
 */
export interface GoogleOAuthSecret {
  encryptedRefreshToken: string;
  scopes: AllowedOAuthScope[];
  googleSub: string;
  needsReconnect?: boolean;
  updatedAt: Timestamp;
}

export const GoogleOAuthSecretSchema = z.object({
  encryptedRefreshToken: z.string().min(1),
  scopes: z.array(AllowedOAuthScopeSchema).min(1),
  googleSub: z.string().min(1),
  needsReconnect: z.boolean().optional(),
  updatedAt: z.instanceof(Timestamp),
});

/**
 * Single message in a user's assistant session.
 */
export interface SessionMessage {
  role: "user" | "model";
  content: string;
  kind?: "chat" | "routine";
  traceId?: string;
  sourceSummary?: string;
  timestamp: Timestamp;
}

export const SessionMessageSchema = z.object({
  role: z.enum(["user", "model"]),
  content: z.string().min(1).max(16000),
  kind: z.enum(["chat", "routine"]).optional(),
  traceId: z.string().min(4).max(128).optional(),
  sourceSummary: z.string().max(300).optional(),
  timestamp: z.instanceof(Timestamp),
});

/**
 * Firestore document: users/{userId}/sessions/{sessionId}
 */
export interface UserSession {
  messages: SessionMessage[];
  lastActiveAt: Timestamp;
  expiresAt?: Timestamp;
}

export const UserSessionSchema = z.object({
  messages: z.array(SessionMessageSchema).max(100),
  lastActiveAt: z.instanceof(Timestamp),
  expiresAt: z.instanceof(Timestamp).optional(),
});

/**
 * Firestore document: families/{familyId}
 */
export interface Family {
  name: string;
  memberIds: string[];
}

export const FamilySchema = z.object({
  name: z.string().min(1).max(100),
  memberIds: z.array(z.string().min(1)).min(1),
});

/**
 * Item inside a shared family list.
 */
export interface FamilyListItem {
  id: string;
  text: string;
  addedBy: string;
  completed: boolean;
  updatedAt: Timestamp;
}

export const FamilyListItemSchema = z.object({
  id: z.string().min(1),
  text: z.string().min(1).max(500),
  addedBy: z.string().min(1),
  completed: z.boolean(),
  updatedAt: z.instanceof(Timestamp),
});

/**
 * Firestore document: family_shared/{familyId}/lists/{listId}
 */
export interface FamilyList {
  title: string;
  items: FamilyListItem[];
}

export const FamilyListSchema = z.object({
  title: z.string().min(1).max(100),
  items: z.array(FamilyListItemSchema).max(500),
});

/**
 * Firestore document: family_shared/{familyId}/events/{eventId}
 */
export interface FamilyEvent {
  title: string;
  startTime: Timestamp;
  endTime: Timestamp;
  createdBy: string;
}

export const FamilyEventSchema = z.object({
  title: z.string().min(1).max(200),
  startTime: z.instanceof(Timestamp),
  endTime: z.instanceof(Timestamp),
  createdBy: z.string().min(1),
});

/**
 * Signed WhatsApp proxy payload forwarded by the TikTak router.
 */
export interface WhatsAppProxyPayload {
  messageId: string;
  from: string;
  text: string;
  timestamp: number;
  routingMode?: "family_only" | "dual_user";
}

export const WhatsAppProxyPayloadSchema = z.object({
  messageId: z.string().min(1).max(128),
  from: PhoneE164Schema,
  text: z.string().min(1).max(4096),
  timestamp: z.number().int().positive(),
  routingMode: z.enum(["family_only", "dual_user"]).optional(),
});

/**
 * Firestore document: magic_links/{tokenHash} (Admin SDK only)
 */
export interface MagicLinkDoc {
  userId: string;
  expiresAt: Timestamp;
  used: boolean;
  createdAt: Timestamp;
}

/**
 * Firestore document: web_sessions/{sessionIdHash} (Admin SDK only)
 */
export interface WebSessionDoc {
  userId: string;
  expiresAt: Timestamp;
  lastAuthAt: Timestamp;
  createdAt: Timestamp;
}

/**
 * Firestore document: oauth_states/{stateHash} (Admin SDK only)
 */
export interface OAuthStateDoc {
  userId: string;
  sessionIdHash: string;
  codeVerifier: string;
  used: boolean;
  expiresAt: Timestamp;
  createdAt: Timestamp;
}

export const VerifyMagicLinkRequestSchema = z.object({
  token: z.string().min(32).max(256),
});

export const UpdatePreferencesRequestSchema = z.object({
  gmailEnabled: z.boolean().optional(),
  calendarEnabled: z.boolean().optional(),
  tasksEnabled: z.boolean().optional(),
  driveEnabled: z.boolean().optional(),
  gmailLevel: ReadOnlyLevelSchema.optional(),
  calendarLevel: ReadActLevelSchema.optional(),
  tasksLevel: ReadActLevelSchema.optional(),
  driveLevel: ReadActLevelSchema.optional(),
  expensesSheetId: z.string().min(5).max(128).nullable().optional(),
  expensesSheetTabName: z.string().trim().min(1).max(100).nullable().optional(),
  receiptRoutineEnabled: z.boolean().optional(),
  receiptRoutineFrequency: ReceiptRoutineFrequencySchema.optional(),
  receiptRoutineDay: z.number().int().min(0).max(28).nullable().optional(),
  receiptRoutineTime: z.string().regex(/^\d{2}:\d{2}$/).optional(),
  receiptSourceFolderId: z.string().min(5).max(128).nullable().optional(),
  receiptSourceFolderName: z.string().max(150).nullable().optional(),
  watchdogEnabled: z.boolean().optional(),
  watchdogDriftPct: z.number().min(0.5).max(50).optional(),
  watchdogDriftAbs: z.number().min(0).max(10_000).optional(),
  watchdogVatRate: z.number().min(0).max(0.5).optional(),
  voiceEnabled: z.boolean().optional(),
  memoryEnabled: z.boolean().optional(),
  blackBoxEnabled: z.boolean().optional(),
  chatRetentionDays: ChatRetentionDaysSchema.optional(),
  familySharedEnabled: z.boolean().default(false),
  systemPromptCustom: z.string().max(1000).optional(),
});

export const PendingActionToolSchema = z.enum([
  "create_task",
  "update_task",
  "complete_task",
  "create_event",
  "update_event",
  "save_memory",
  "create_drive_file",
  "update_drive_file",
  "add_expense_receipt",
]);
export type PendingActionTool = z.infer<typeof PendingActionToolSchema>;

export const CreateTaskPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  notes: z.string().trim().max(500).optional(),
  dueIso: z.string().datetime({offset: true}).optional(),
  conflictWarnings: z.array(z.string().max(300)).max(10).optional(),
});

export const CompleteTaskPayloadSchema = z.object({
  taskId: z.string().regex(/^[a-zA-Z0-9_=-]{2,128}$/),
  title: z.string().trim().max(200).optional(),
});

export const UpdateTaskPayloadSchema = z.object({
  taskId: z.string().regex(/^[a-zA-Z0-9_=-]{2,128}$/),
  title: z.string().trim().min(1).max(200).optional(),
  notes: z.string().trim().max(500).optional(),
  dueIso: z.string().datetime({offset: true}).optional(),
  conflictWarnings: z.array(z.string().max(300)).max(10).optional(),
});

export const MAX_EVENT_ATTENDEES = 5;

const EventAttendeesSchema = z
  .array(z.string().trim().toLowerCase().email().max(254))
  .max(MAX_EVENT_ATTENDEES)
  .transform((list) => Array.from(new Set(list)))
  .optional();

export const CreateEventPayloadSchema = z.object({
  title: z.string().trim().min(1).max(200),
  startIso: z.string().datetime({offset: true}),
  endIso: z.string().datetime({offset: true}),
  location: z.string().trim().max(200).optional(),
  attendees: EventAttendeesSchema,
  conflictWarnings: z.array(z.string().max(300)).max(10).optional(),
});

export const UpdateEventPayloadSchema = z.object({
  eventId: z.string().regex(/^[a-zA-Z0-9_-]{2,128}$/),
  title: z.string().trim().min(1).max(200).optional(),
  startIso: z.string().datetime({offset: true}).optional(),
  endIso: z.string().datetime({offset: true}).optional(),
  location: z.string().trim().max(200).optional(),
  attendees: EventAttendeesSchema,
  conflictWarnings: z.array(z.string().max(300)).max(10).optional(),
});

export type FieldOriginKind =
  | "external_email"
  | "external_drive"
  | "external_web"
  | "external_attachment"
  | "user_settings"
  | "user_prompt";

export interface FieldProvenanceEntry {
  sourceId?: string;
  origin: FieldOriginKind;
  labelHe: string;
}

export interface PendingActionDoc {
  userId: string;
  toolName: PendingActionTool;
  payload: Record<string, unknown>;
  payloadHash: string;
  status: "pending" | "approved" | "executed" | "rejected" | "expired";
  executionKey: string;
  traceId?: string;
  readExternalData?: boolean;
  fieldProvenance?: Record<string, FieldProvenanceEntry>;
  primarySourceId?: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  executedAt?: Timestamp;
}

export type TraceSourceKind =
  | "gmail_search"
  | "gmail_thread"
  | "calendar_window"
  | "tasks_list"
  | "drive_list"
  | "drive_file"
  | "web_search"
  | "attachment";

export interface TraceSource {
  sourceId: string;
  kind: TraceSourceKind;
  labelHe: string;
  externalId?: string;
  count?: number;
  isExternal: boolean;
}

export interface TraceStep {
  kind:
    | "read"
    | "check"
    | "propose"
    | "execute"
    | "outbound"
    | "negative"
    | "radar";
  labelHe: string;
  sourceIds?: string[];
  timestampMs: number;
}

export interface TraceOutboundEvent {
  target: "web_search" | "deep_research";
  labelHe: string;
  payloadPreview: string;
}

export interface TraceDoc {
  userId: string;
  turnId: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
  permissionSnapshot: {
    gmailLevel: string;
    calendarLevel: string;
    tasksLevel: string;
    driveLevel: string;
    familySharedEnabled: boolean;
  };
  sources: TraceSource[];
  steps: TraceStep[];
  outboundEvents: TraceOutboundEvent[];
  negativeServices: string[];
  securityFlags: {
    readExternalData: boolean;
    suspiciousContentDetected: boolean;
    suspiciousSnippet?: string;
  };
  modelExplanation?: string;
}

export const VoiceTranscribeRequestSchema = z.object({
  audioBase64: z.string().min(16).max(14_000_000),
  mimeType: z.enum([
    "audio/mp4",
    "audio/webm",
    "audio/ogg",
    "audio/mpeg",
    "audio/wav",
  ]),
  durationSec: z.number().int().min(1).max(120),
});

export const ResearchDocTypeSchema = z.enum([
  "trip_plan",
  "research",
  "comparison",
]);
export type ResearchDocType = z.infer<typeof ResearchDocTypeSchema>;

export const ProposeResearchPayloadSchema = z.object({
  title: z.string().trim().min(2).max(150),
  brief: z.string().trim().min(10).max(1500),
  docType: ResearchDocTypeSchema.default("research"),
});

export interface ResearchSource {
  title: string;
  url: string;
}

export interface ResearchJobDoc {
  userId: string;
  title: string;
  brief: string;
  docType: ResearchDocType;
  status: "pending" | "running" | "completed" | "failed" | "rejected";
  documentId?: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

export interface UserDocumentDoc {
  title: string;
  docType: ResearchDocType;
  content: string;
  sources: ResearchSource[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export const UpdateDocumentRequestSchema = z.object({
  title: z.string().trim().min(1).max(150).optional(),
  content: z.string().trim().min(1).max(50000).optional(),
});

export const SaveDocumentPayloadSchema = z.object({
  title: z.string().trim().min(2).max(150),
  content: z.string().trim().min(10).max(30000),
  docType: ResearchDocTypeSchema.default("research"),
});

export const RoutineSourceSchema = z.enum([
  "gmail",
  "calendar",
  "tasks",
  "web_search",
]);
export type RoutineSource = z.infer<typeof RoutineSourceSchema>;

export const CreateRoutinePayloadSchema = z.object({
  title: z.string().trim().min(2).max(120),
  prompt: z.string().trim().min(5).max(600),
  days: z
    .array(z.number().int().min(0).max(6))
    .min(1)
    .max(7)
    .default([0, 1, 2, 3, 4]),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Must be HH:MM"),
  tz: z.string().min(3).max(64).default("Asia/Jerusalem"),
  allowedSources: z.array(RoutineSourceSchema).max(4).default(["web_search"]),
  allowTaskProposals: z.boolean().default(false),
});

export const UpdateRoutineRequestSchema = z.object({
  title: z.string().trim().min(2).max(120).optional(),
  prompt: z.string().trim().min(5).max(600).optional(),
  days: z.array(z.number().int().min(0).max(6)).min(1).max(7).optional(),
  time: z
    .string()
    .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
    .optional(),
  enabled: z.boolean().optional(),
});

export interface RoutineDoc {
  userId: string;
  title: string;
  prompt: string;
  allowedSources: RoutineSource[];
  allowTaskProposals: boolean;
  linkedSpaceId?: string | null;
  days: number[];
  time: string;
  tz: string;
  enabled: boolean;
  nextRunAt: Timestamp;
  lastRunAt?: Timestamp;
  lastStatus?: "executed" | "skipped" | "failed";
  failureCount: number;
  createdAt: Timestamp;
}

export interface RoutineRunDoc {
  routineId: string;
  userId: string;
  status: "running" | "executed" | "skipped" | "failed";
  startedAt: Timestamp;
  finishedAt?: Timestamp;
}

export const ALLOWED_ATTACHMENT_MIMES = [
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/pdf",
  "text/plain",
  "text/csv",
  "text/markdown",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export const ChatAttachmentSchema = z.object({
  name: z.string().trim().min(1).max(255),
  mimeType: z.enum(ALLOWED_ATTACHMENT_MIMES),
  dataBase64: z.string().min(1),
});

export const ChatRequestSchema = z
  .object({
    messageId: z.string().min(8).max(128),
    text: z.string().trim().max(4096).optional().default(""),
    attachment: ChatAttachmentSchema.optional(),
    attachments: z.array(ChatAttachmentSchema).max(5).optional(),
  })
  .refine(
    (data) =>
      data.text.length >= 1 ||
      Boolean(data.attachment) ||
      Boolean(data.attachments && data.attachments.length > 0),
    {
      message: "Either text or attachment is required",
    }
  );

export interface EphemeralAttachmentDoc {
  userId: string;
  mimeType: string;
  dataBase64: string;
  chunkCount?: number;
  byteSize: number;
  heldForPendingAction?: boolean;
  pendingActionId?: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

export const GoogleSignInRequestSchema = z.object({
  idToken: z.string().min(20).max(8192),
});

export const PushSubscribeRequestSchema = z.object({
  deviceId: z.string().min(8).max(128),
  subscription: z.object({
    endpoint: z.string().url().max(2048),
    keys: z.object({
      p256dh: z.string().min(10).max(512),
      auth: z.string().min(10).max(512),
    }),
  }),
});

export interface ProcessedMessageDoc {
  userId: string;
  createdAt: Timestamp;
  expiresAt: Timestamp;
}

export interface TurnLockDoc {
  lockedAt: Timestamp;
  expiresAt: Timestamp;
  cancelled?: boolean;
}

export interface PushSubscriptionDoc {
  sessionIdHash: string;
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  updatedAt: Timestamp;
}

export const MemoryTextSchema = z.string().trim().min(1).max(300);

export const MemoryCreateRequestSchema = z.object({
  text: z.string().trim().min(1).max(15000),
});

export const MemoryUpdateRequestSchema = z.object({
  text: MemoryTextSchema,
});

export const SaveMemoryPayloadSchema = z.object({
  text: MemoryTextSchema,
});

export interface UserMemoryDoc {
  text: string;
  source: "user_explicit";
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

export const DRIVE_MIME_FOLDER = "application/vnd.google-apps.folder";
export const DRIVE_MIME_SHEET = "application/vnd.google-apps.spreadsheet";
export const DRIVE_MIME_DOC = "application/vnd.google-apps.document";
export const DRIVE_MIME_SLIDES = "application/vnd.google-apps.presentation";

export const ALLOWED_DRIVE_MIMES = [
  DRIVE_MIME_SHEET,
  DRIVE_MIME_DOC,
  DRIVE_MIME_SLIDES,
] as const;

export type AllowedDriveMime = (typeof ALLOWED_DRIVE_MIMES)[number];

export const DriveFileTypeSchema = z.enum(["sheet", "doc", "slides"]);
export type DriveFileType = z.infer<typeof DriveFileTypeSchema>;

export const DriveFileIdSchema = z
  .string()
  .regex(/^[a-zA-Z0-9_-]{5,128}$/, "Invalid Drive fileId");

export const AttachDriveFilesRequestSchema = z.object({
  fileIds: z.array(DriveFileIdSchema).min(1).max(20),
});

export const CreateDriveFilePayloadSchema = z.object({
  title: z.string().trim().min(1).max(150),
  fileType: DriveFileTypeSchema,
  initialContent: z.string().trim().max(15000).optional(),
  initialRows: z
    .array(z.array(z.string().max(500)).max(20))
    .max(50)
    .optional(),
});

export const UpdateDriveFilePayloadSchema = z.object({
  fileId: DriveFileIdSchema,
  fileName: z.string().trim().min(1).max(150).optional(),
  fileType: DriveFileTypeSchema,
  operation: z.enum([
    "append_rows",
    "update_range",
    "append_text",
    "add_slide",
  ]),
  range: z.string().trim().min(1).max(100).optional(),
  rows: z.array(z.array(z.string().max(500)).max(20)).max(50).optional(),
  text: z.string().trim().min(1).max(10000).optional(),
  slideTitle: z.string().trim().min(1).max(200).optional(),
});

export const SetExpensesFolderRequestSchema = z.object({
  folderId: DriveFileIdSchema.nullable(),
});

export const AddExpenseReceiptPayloadSchema = z.object({
  sheetId: DriveFileIdSchema,
  sheetName: z.string().trim().min(1).max(150).optional(),
  tabName: z.string().trim().min(1).max(100).optional(),
  targetFolderId: DriveFileIdSchema.optional(),
  targetFolderName: z.string().trim().min(1).max(150).optional(),
  attachmentId: z.string().regex(/^[a-zA-Z0-9_-]{8,128}$/),
  receiptFileName: z.string().trim().min(1).max(150),
  expenseGroup: z.string().trim().min(1).max(100),
  expenseType: z.string().trim().max(100).default(""),
  vendor: z.string().trim().min(1).max(150),
  invoiceNumber: z.string().trim().max(100).default(""),
  invoiceDate: z.string().trim().min(1).max(30),
  invoiceTime: z.string().trim().max(20).optional(),
  amount: z.number().finite().nonnegative().max(10_000_000),
  currency: z.string().trim().max(10).default("₪"),
  description: z.string().trim().max(500).default(""),
  isNewCategoryOrType: z.boolean().optional(),
  newCategoryNote: z.string().trim().max(200).optional(),
  duplicateWarning: z.string().trim().max(250).optional(),
});

/**
 * Firestore document: users/{userId}/drive_files/{fileId}
 * Owner read, Admin SDK write-only.
 */
export interface UserDriveFileDoc {
  fileId: string;
  name: string;
  mimeType: AllowedDriveMime;
  fileType: DriveFileType;
  webViewLink: string;
  modifiedTime: string;
  source: "picked" | "created";
  addedAt: Timestamp;
}

// ============================================================
// Batch Receipt Capture, Dedup Ledger & Watchdog-Ready Schema
// ============================================================

export const ReceiptDocumentTypeSchema = z.enum([
  "invoice",
  "receipt",
  "credit_note",
]);
export type ReceiptDocumentType = z.infer<typeof ReceiptDocumentTypeSchema>;

export const ReceiptLineItemSchema = z.object({
  rawName: z.string().trim().min(1).max(200),
  qty: z.coerce.number().finite().nonnegative().max(1_000_000).default(1),
  unit: z.string().trim().max(40).nullish(),
  unitPrice: z.coerce.number().finite().max(10_000_000).default(0),
  lineDiscount: z.coerce.number().finite().nonnegative().max(10_000_000)
    .nullish(),
  lineTotal: z.coerce.number().finite().max(10_000_000).default(0),
});
export type ReceiptLineItem = z.infer<typeof ReceiptLineItemSchema>;

export const ExtractedReceiptSchema = z.object({
  isFinancialReceipt: z.boolean().default(true),
  confidence: z.coerce.number().min(0).max(1).default(0.8),
  documentType: ReceiptDocumentTypeSchema.default("receipt"),
  expenseGroup: z.string().trim().max(100).default("שונות"),
  expenseType: z.string().trim().max(100).default(""),
  vendor: z.string().trim().max(150).default(""),
  vendorTaxId: z.string().trim().max(40).nullish(),
  invoiceNumber: z.string().trim().max(100).default(""),
  invoiceDate: z.string().trim().max(30).default(""),
  invoiceTime: z.string().trim().max(20).nullish(),
  subtotal: z.coerce.number().finite().max(10_000_000).nullish(),
  vatAmount: z.coerce.number().finite().max(10_000_000).nullish(),
  amount: z.coerce.number().finite().max(10_000_000).default(0),
  currency: z.string().trim().max(10).default("₪"),
  description: z.string().trim().max(500).default(""),
  receiptFileName: z.string().trim().max(150).default("receipt"),
  isNewCategoryOrType: z.boolean().optional(),
  newCategoryNote: z.string().trim().max(200).optional(),
  lineItems: z.array(ReceiptLineItemSchema).max(100).nullish(),
});
export type ExtractedReceipt = z.infer<typeof ExtractedReceiptSchema>;

export type ReceiptBatchStatus =
  | "extracting"
  | "pending_approval"
  | "partially_approved"
  | "approved"
  | "cancelled"
  | "failed";

export type ReceiptBatchSource =
  | "chat_upload"
  | "drive_routine"
  | "drive_manual";

export type ReceiptBatchItemStatus =
  | "pending"
  | "valid"
  | "duplicate"
  | "needs_review"
  | "error"
  | "approved"
  | "skipped";

export interface ReceiptBatchItem {
  itemId: string;
  originalFileName: string;
  mimeType: string;
  attachmentId?: string;
  driveFileId?: string;
  contentHash: string;
  status: ReceiptBatchItemStatus;
  checked: boolean;
  extracted?: ExtractedReceipt;
  duplicateReason?: string;
  duplicateOfLedgerId?: string;
  errorReason?: string;
  driveArchiveUrl?: string;
  watchdogSummary?: string;
  watchdogReport?: WatchdogCheckResult;
}

export interface ReceiptBatchSummary {
  total: number;
  valid: number;
  duplicate: number;
  needsReview: number;
  watchdogAlerts: number;
}

/**
 * Firestore document: users/{userId}/receipt_batches/{batchId}
 * Backend Admin SDK only.
 */
export interface ReceiptBatchDoc {
  batchId: string;
  userId: string;
  status: ReceiptBatchStatus;
  source: ReceiptBatchSource;
  sheetId?: string | null;
  sheetName?: string | null;
  tabName?: string | null;
  targetFolderId?: string | null;
  targetFolderName?: string | null;
  summary: ReceiptBatchSummary;
  items: ReceiptBatchItem[];
  createdAt: Timestamp;
  updatedAt: Timestamp;
  expiresAt: Timestamp;
  approvedAt?: Timestamp;
  approvedCount?: number;
  failedCount?: number;
}

/**
 * Firestore document: users/{userId}/receipt_ledger/{ledgerId}
 * Backend Admin SDK only.
 */
export interface ReceiptLedgerDoc {
  ledgerId: string;
  batchId?: string;
  contentHash: string;
  driveFileId?: string;
  compositeKey: string;
  driveArchiveFileId?: string;
  driveArchiveUrl?: string;
  vendor: string;
  vendorNorm: string;
  invoiceNumber: string;
  invoiceDate: string;
  amount: number;
  currency: string;
  documentType: ReceiptDocumentType;
  approvedAt: Timestamp;
}

/**
 * Firestore document: users/{userId}/receipt_sync_runs/{runId}
 * Backend Admin SDK only.
 */
export interface ReceiptSyncRunDoc {
  runId: string;
  trigger: "scheduled" | "manual";
  startedAt: Timestamp;
  finishedAt?: Timestamp;
  scanned: number;
  queued: number;
  skippedDuplicate: number;
  failed: number;
  batchId?: string | null;
  status: "running" | "completed" | "no_new_files" | "error";
  errorMessage?: string;
}

export const ReceiptBatchUploadFileSchema = z.object({
  fileName: z.string().trim().min(1).max(200),
  mimeType: z.enum([
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/heic",
    "image/heif",
    "application/pdf",
  ]),
  dataBase64: z.string().min(16).max(14_000_000),
});

export const ReceiptBatchUploadRequestSchema = z.object({
  files: z.array(ReceiptBatchUploadFileSchema).min(1).max(10),
});

export const ReceiptBatchItemOverrideSchema = z.object({
  expenseGroup: z.string().trim().min(1).max(100).optional(),
  expenseType: z.string().trim().max(100).optional(),
  vendor: z.string().trim().min(1).max(150).optional(),
  invoiceNumber: z.string().trim().max(100).optional(),
  invoiceDate: z.string().trim().min(1).max(30).optional(),
  amount: z.number().finite().nonnegative().max(10_000_000).optional(),
  description: z.string().trim().max(500).optional(),
  receiptFileName: z.string().trim().min(1).max(150).optional(),
});

export const ApproveReceiptBatchRequestSchema = z.object({
  items: z.array(
    z.object({
      itemId: z.string().min(1).max(100),
      checked: z.boolean(),
      overrides: ReceiptBatchItemOverrideSchema.optional(),
    })
  ).min(1).max(25),
});

// ============================================================
// PriceWatch Watchdog Types & Schemas
// ============================================================

export type WatchdogAlertType =
  | "price_drift"
  | "math_error"
  | "vat_error"
  | "duplicate"
  | "open_credit"
  | "new_vendor";

export type WatchdogAlertSeverity = "high" | "medium" | "info";

export interface WatchdogAlert {
  type: WatchdogAlertType;
  severity: WatchdogAlertSeverity;
  messageHe: string;
  itemName?: string;
  chargedUnitPrice?: number;
  lastUnitPrice?: number;
  lastInvoiceDate?: string;
  qty?: number;
  deltaPct?: number;
  overchargeAmount?: number;
  creditId?: string;
  creditInvoiceNumber?: string;
  creditAmount?: number;
}

export interface WatchdogCheckResult {
  status: "ok" | "alert" | "new_vendor";
  potentialOverchargeTotal: number;
  currency: string;
  alerts: WatchdogAlert[];
  summaryLine: string;
  vendorName?: string;
  invoiceNumber?: string;
  invoiceDate?: string;
}

export interface VendorDoc {
  vendorId: string;
  displayName: string;
  normalizedName: string;
  taxId?: string;
  defaultCurrency: string;
  invoiceCount: number;
  createdAt: Timestamp;
  lastInvoiceAt: Timestamp;
}

export interface VendorPricePoint {
  invoiceNumber: string;
  date: string;
  unitPrice: number;
  qty: number;
}

export interface VendorItemDoc {
  itemId: string;
  canonicalName: string;
  normalizedName: string;
  aliases: string[];
  unit: string;
  lastUnitPrice: number;
  lastInvoiceDate: string;
  avgUnitPrice: number;
  recentPrices: VendorPricePoint[];
  updatedAt: Timestamp;
}

export type WatchdogCreditStatus = "open" | "applied" | "dismissed";

export interface WatchdogCreditDoc {
  creditId: string;
  vendorId: string;
  vendorName: string;
  invoiceNumber: string;
  amount: number;
  currency: string;
  issuedDate: string;
  status: WatchdogCreditStatus;
  appliedToInvoiceId?: string;
  createdAt: Timestamp;
}

export interface WatchdogReportDoc extends WatchdogCheckResult {
  reportId: string;
  batchId?: string;
  vendorId: string;
  createdAt: Timestamp;
}

export const WatchdogCreditStatusUpdateSchema = z.object({
  status: z.enum(["open", "applied", "dismissed"]),
  appliedToInvoiceId: z.string().trim().max(100).optional(),
});

export const WatchdogDisputeDraftRequestSchema = z.object({
  vendorName: z.string().trim().min(1).max(150),
  invoiceNumber: z.string().trim().max(100).default(""),
  invoiceDate: z.string().trim().max(30).default(""),
  currency: z.string().trim().max(10).default("₪"),
  alerts: z.array(
    z.object({
      type: z.enum([
        "price_drift",
        "math_error",
        "vat_error",
        "duplicate",
        "open_credit",
        "new_vendor",
      ]),
      severity: z.enum(["high", "medium", "info"]),
      messageHe: z.string().max(400),
      itemName: z.string().max(200).optional(),
      chargedUnitPrice: z.number().finite().optional(),
      lastUnitPrice: z.number().finite().optional(),
      lastInvoiceDate: z.string().max(40).optional(),
      qty: z.number().finite().optional(),
      deltaPct: z.number().finite().optional(),
      overchargeAmount: z.number().finite().optional(),
      creditInvoiceNumber: z.string().max(100).optional(),
      creditAmount: z.number().finite().optional(),
    })
  ).max(50),
});

// ============================================================
// Deep Gmail Research (2-Pass + Bounded Pass 3 PDF Extraction)
// ============================================================

export type GmailResearchStatus =
  | "pending"
  | "running"
  | "completed"
  | "cancelled"
  | "failed";

export type GmailResearchStage =
  | "queued"
  | "listing"
  | "fetching_meta"
  | "analyzing"
  | "fetching_bodies"
  | "extracting_pdfs"
  | "synthesizing"
  | "done";

export interface GmailResearchProgress {
  scanned: number;
  total: number;
  matched: number;
  pdfsExtracted: number;
}

/**
 * Firestore document: gmail_research_jobs/{jobId}
 * Backend Admin SDK only.
 */
export interface GmailResearchJobDoc {
  jobId: string;
  userId: string;
  title: string;
  userPrompt: string;
  gmailQuery: string;
  maxEmails: number;
  status: GmailResearchStatus;
  stage: GmailResearchStage;
  progress: GmailResearchProgress;
  docId?: string;
  errorMessage?: string;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  expiresAt: Timestamp;
}

// ============================================================
// Generic Spaces Engine (מרחבים) — Phase 1
// ============================================================

export const MAX_SPACES_PER_USER = 30;
export const MAX_RECORDS_PER_SPACE = 500;
export const MAX_FIELDS_PER_SPACE = 25;
export const MAX_STATUSES_PER_SPACE = 10;

export const SPACE_ICON_ALLOWLIST = [
  "💳", "📌", "📅", "🎂", "🛒", "💰", "✈️", "🏠",
  "🧵", "🎯", "📚", "💊", "🚗", "🧾", "⭐", "🗂️",
  "🛠️", "🌱", "🎁", "🏋️", "🐶", "🍽️", "💡", "📦",
] as const;

export const SpaceIconSchema = z.enum(SPACE_ICON_ALLOWLIST);
export type SpaceIcon = z.infer<typeof SpaceIconSchema>;

export const SpaceScopeSchema = z.enum(["private", "family_shared"]);
export type SpaceScope = z.infer<typeof SpaceScopeSchema>;

export const SpaceColorSchema = z.enum([
  "green", "amber", "red", "blue", "gray",
]);
export type SpaceColor = z.infer<typeof SpaceColorSchema>;

export const SpaceFieldTypeSchema = z.enum([
  "text", "number", "currency", "date", "select", "boolean", "note",
]);
export type SpaceFieldType = z.infer<typeof SpaceFieldTypeSchema>;

export const SpaceFieldRoleSchema = z.enum([
  "primaryAmount",
  "currency",
  "cadence",
  "dueDate",
  "secondaryDueDate",
  "receiptDate",
]);
export type SpaceFieldRole = z.infer<typeof SpaceFieldRoleSchema>;

export const SpaceFieldKeySchema = z
  .string()
  .regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/, "Invalid field key");

export const SpaceStatusKeySchema = z
  .string()
  .regex(/^[a-z][a-z0-9_]{1,39}$/, "Invalid status key");

export const SpaceIdSchema = z
  .string()
  .regex(/^(subscriptions|sp_[a-z0-9]{8,24})$/, "Invalid spaceId");

export const SpaceFieldDefSchema = z.object({
  key: SpaceFieldKeySchema,
  label: z.string().trim().min(1).max(60),
  type: SpaceFieldTypeSchema,
  role: SpaceFieldRoleSchema.optional(),
  required: z.boolean().optional(),
  options: z.array(z.object({
    value: z.string().trim().min(1).max(40),
    label: z.string().trim().min(1).max(40),
  })).max(20).optional(),
  showInCard: z.boolean().optional(),
});
export type SpaceFieldDef = z.infer<typeof SpaceFieldDefSchema>;

export const SpaceStatusDefSchema = z.object({
  key: SpaceStatusKeySchema,
  label: z.string().trim().min(1).max(40),
  color: SpaceColorSchema,
  isDefaultNew: z.boolean().optional(),
  isDefaultManual: z.boolean().optional(),
  isArchived: z.boolean().optional(),
});
export type SpaceStatusDef = z.infer<typeof SpaceStatusDefSchema>;

export const SummaryExcludedBucketKeySchema = z.enum([
  "review", "yearly", "weekly", "foreign_currency", "usage_based",
]);
export type SummaryExcludedBucketKey = z.infer<
  typeof SummaryExcludedBucketKeySchema
>;

export const SummaryConfigSchema = z.object({
  mode: z.enum(["sum_by_role"]),
  amountFieldKey: SpaceFieldKeySchema,
  currencyFieldKey: SpaceFieldKeySchema.optional(),
  cadenceFieldKey: SpaceFieldKeySchema.optional(),
  includedStatuses: z.array(SpaceStatusKeySchema).min(1).max(10),
  includedCadence: z.string().trim().min(1).max(40).optional(),
  primaryCurrency: z.string().trim().min(1).max(10).optional(),
  primaryLabelHe: z.string().trim().min(1).max(80),
  excludedBuckets: z.array(z.object({
    key: SummaryExcludedBucketKeySchema,
    labelHe: z.string().trim().min(1).max(40),
  })).max(10).optional(),
});
export type SummaryConfig = z.infer<typeof SummaryConfigSchema>;

export const SpaceSectionDefSchema = z.object({
  id: z.string().regex(/^[a-z0-9_-]{2,40}$/),
  titleHe: z.string().trim().min(1).max(60),
  statuses: z.array(SpaceStatusKeySchema).min(1).max(10).optional(),
  includeFlagged: z.boolean().optional(),
  dateRole: z.enum([
    "dueDate", "secondaryDueDate", "nearest_of_due_dates",
  ]).optional(),
  withinDays: z.number().int().min(1).max(365).optional(),
  excludeIdsFromPreviousSections: z.boolean().default(true),
  sortOrder: z.enum(["date_asc", "date_desc", "new_first"]),
  nullDateOrder: z.enum(["last", "first"]).default("last"),
  maxItems: z.number().int().min(1).max(50).default(10),
});
export type SpaceSectionDef = z.infer<typeof SpaceSectionDefSchema>;

export const CreateSpaceRequestSchema = z.object({
  reservedId: z.enum(["subscriptions"]).optional(),
  title: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(""),
  icon: SpaceIconSchema.default("📌"),
  scope: SpaceScopeSchema.default("private"),
  familyId: z.string().trim().min(2).max(128).optional(),
  syncPipelineId: z.string().regex(/^[a-z0-9_]{2,40}$/).optional(),
  fields: z.array(SpaceFieldDefSchema).min(1).max(MAX_FIELDS_PER_SPACE),
  statuses: z.array(SpaceStatusDefSchema).min(1).max(MAX_STATUSES_PER_SPACE),
  summaryConfig: SummaryConfigSchema.optional(),
  sections: z.array(SpaceSectionDefSchema).max(5).optional(),
  noHardDelete: z.boolean().default(true),
}).superRefine((val, ctx) => {
  if (val.scope === "family_shared" && !val.familyId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "familyId is required when scope is family_shared",
      path: ["familyId"],
    });
  }
  if (val.reservedId && val.scope !== "private") {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Reserved space IDs are only allowed for private spaces",
      path: ["reservedId"],
    });
  }
  const fieldKeys = new Set<string>();
  for (const f of val.fields) {
    if (f.key === "name" || f.key === "unknownNote") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Field key '${f.key}' is reserved on the record envelope`,
        path: ["fields"],
      });
    }
    if (fieldKeys.has(f.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate field key '${f.key}'`,
        path: ["fields"],
      });
    }
    fieldKeys.add(f.key);
  }
  const statusKeys = new Set<string>();
  for (const s of val.statuses) {
    if (statusKeys.has(s.key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Duplicate status key '${s.key}'`,
        path: ["statuses"],
      });
    }
    statusKeys.add(s.key);
  }
});
export type CreateSpaceRequest = z.infer<typeof CreateSpaceRequestSchema>;

export const UpdateSpaceRequestSchema = z.object({
  title: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(300).optional(),
  icon: SpaceIconSchema.optional(),
  fields: z.array(SpaceFieldDefSchema).min(1).max(MAX_FIELDS_PER_SPACE)
    .optional(),
  statuses: z.array(SpaceStatusDefSchema).min(1).max(MAX_STATUSES_PER_SPACE)
    .optional(),
  summaryConfig: SummaryConfigSchema.nullable().optional(),
  sections: z.array(SpaceSectionDefSchema).max(5).nullable().optional(),
  noHardDelete: z.boolean().optional(),
  statusRemap: z.record(z.string(), SpaceStatusKeySchema).optional(),
});
export type UpdateSpaceRequest = z.infer<typeof UpdateSpaceRequestSchema>;

export const SpaceFieldValueSchema = z.union([
  z.string().max(500),
  z.number().finite(),
  z.boolean(),
  z.null(),
]);
export type SpaceFieldValue = z.infer<typeof SpaceFieldValueSchema>;

export const AddSpaceRecordRequestSchema = z.object({
  name: z.string().trim().min(1).max(120),
  status: SpaceStatusKeySchema.optional(),
  unknownNote: z.string().trim().max(300).nullable().optional(),
  fields: z.record(z.string(), SpaceFieldValueSchema).default({}),
});

export const UpdateSpaceRecordRequestSchema = z.object({
  name: z.string().trim().min(1).max(120).optional(),
  unknownNote: z.string().trim().max(300).nullable().optional(),
  fields: z.record(z.string(), SpaceFieldValueSchema).optional(),
});

export const SetRecordStatusRequestSchema = z.object({
  status: SpaceStatusKeySchema,
});

export const AcknowledgeRecordRequestSchema = z.object({
  target: z.enum(["new", "cancellation"]).default("new"),
});

export const ResolvePriceChangeRequestSchema = z.object({
  decision: z.enum(["accept", "keep"]),
});

export const SetSpacePausedRequestSchema = z.object({
  isPaused: z.boolean(),
});

export const DeleteSpaceRequestSchema = z.object({
  confirm: z.literal(true),
  linkedRoutineAction: z.enum(["pause", "delete"]).default("pause"),
});

export const UpsertRecordPayloadSchema = z.object({
  name: z.string().trim().min(1).max(120),
  seedKey: z.string().trim().min(1).max(160).nullable().optional(),
  source: z.string().trim().min(1).max(40),
  eventKind: z.enum([
    "charge", "trial", "renewal_notice", "cancellation", "refund", "failed",
  ]).default("charge"),
  unknownNote: z.string().trim().max(300).nullable().optional(),
  fields: z.record(z.string(), SpaceFieldValueSchema).default({}),
  sourceMessageId: z.string().trim().max(128).nullable().optional(),
  sourceSender: z.string().trim().max(120).nullable().optional(),
});
export type UpsertRecordPayload = z.infer<typeof UpsertRecordPayloadSchema>;

export type UpsertRecordOutcome =
  | "created"
  | "priceChanged"
  | "chargedAfterCancel"
  | "cancellationDetected"
  | "unchanged";

export interface UpsertRecordResult {
  outcome: UpsertRecordOutcome;
  recordId: string | null;
}

export interface SpaceLastExternalUpdate {
  source: string;
  timestamp: Timestamp;
}

export interface SpaceLastSyncError {
  code: string;
  messageHe: string;
  timestamp: Timestamp;
}

/**
 * Firestore document:
 *   users/{userId}/spaces/{spaceId}
 *   family_shared/{familyId}/spaces/{spaceId}
 */
export interface SpaceMetaDoc {
  id: string;
  title: string;
  description: string;
  icon: SpaceIcon;
  scope: SpaceScope;
  familyId?: string;
  createdBy: string;
  syncPipelineId?: string;
  linkedRoutineId?: string | null;
  fields: SpaceFieldDef[];
  statuses: SpaceStatusDef[];
  summaryConfig?: SummaryConfig | null;
  sections?: SpaceSectionDef[] | null;
  noHardDelete: boolean;
  isPaused: boolean;
  lastExternalUpdate?: SpaceLastExternalUpdate | null;
  lastSuccessfulSyncAt?: Timestamp | null;
  lastSyncError?: SpaceLastSyncError | null;
  recordCount: number;
  newCount: number;
  flagCount: number;
  statusCounts: Record<string, number>;
  createdAt: Timestamp;
  updatedAt: Timestamp;
}

/**
 * Firestore document:
 *   users/{userId}/spaces/{spaceId}/records/{recordId}
 *   family_shared/{familyId}/spaces/{spaceId}/records/{recordId}
 */
export interface SpaceRecordDoc {
  id: string;
  name: string;
  unknownNote: string | null;
  seedKey: string | null;
  status: string;
  fields: Record<string, SpaceFieldValue>;
  createdSource: string;
  userEditedFields: string[];
  isNew: boolean;
  priceChanged: boolean;
  detectedAmount: number | null;
  detectedCurrency: string | null;
  dismissedAmount: number | null;
  dismissedCurrency: string | null;
  chargedAfterCancel: boolean;
  cancellationDetected: boolean;
  lastSourceMessageId: string | null;
  lastSourceSender: string | null;
  lastUpdatedAt: Timestamp;
  createdAt: Timestamp;
}

// ============================================================
// Spaces Phase 2 — Subscriptions Scan Jobs
// ============================================================

export type SpaceScanStatus =
  | "queued"
  | "running"
  | "completed"
  | "partial_rate_limited"
  | "auth_expired"
  | "failed";

/**
 * Firestore document: spaces_scan_jobs/{jobId} (Admin SDK only, 7-day TTL)
 */
export interface SpaceScanJobDoc {
  jobId: string;
  userId: string;
  spaceId: string;
  status: SpaceScanStatus;
  scanned: number;
  total: number;
  createdCount: number;
  priceChangedCount: number;
  chargedAfterCancelCount: number;
  cancellationDetectedCount: number;
  errorMessageHe?: string | null;
  createdAt: Timestamp;
  updatedAt: Timestamp;
  expiresAt: Timestamp;
}
