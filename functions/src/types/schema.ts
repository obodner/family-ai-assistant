import {Timestamp} from "firebase-admin/firestore";
import {z} from "zod";

/**
 * Strictly allowed MVP read-only Google OAuth scopes.
 * Any write or Drive scope is explicitly forbidden.
 */
export const ALLOWED_OAUTH_SCOPES = [
  "https://www.googleapis.com/auth/gmail.readonly",
  "https://www.googleapis.com/auth/calendar.readonly",
  "https://www.googleapis.com/auth/tasks.readonly",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "openid",
  "email",
  "profile",
] as const;

export const OAUTH_REQUEST_SCOPES = [
  "openid",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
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

/**
 * Firestore document: users/{userId}
 */
export interface UserProfile {
  phoneE164: string;
  displayName: string;
  familyId: string | null;
  role: UserRole;
  expectedEmail?: string | null;
  createdAt: Timestamp;
}

export const UserProfileSchema = z.object({
  phoneE164: PhoneE164Schema,
  displayName: z.string().min(1).max(100),
  familyId: z.string().min(1).nullable(),
  role: UserRoleSchema,
  expectedEmail: z.string().email().nullable().optional(),
  createdAt: z.instanceof(Timestamp),
});

/**
 * Firestore document: users/{userId}/config/preferences
 */
export interface UserPreferences {
  gmailEnabled: boolean;
  calendarEnabled: boolean;
  tasksEnabled: boolean;
  familySharedEnabled: boolean;
  systemPromptCustom?: string;
}

export const UserPreferencesSchema = z.object({
  gmailEnabled: z.boolean().default(false),
  calendarEnabled: z.boolean().default(false),
  tasksEnabled: z.boolean().default(false),
  familySharedEnabled: z.boolean().default(true),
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
  updatedAt: Timestamp;
}

export const GoogleOAuthSecretSchema = z.object({
  encryptedRefreshToken: z.string().min(1),
  scopes: z.array(AllowedOAuthScopeSchema).min(1),
  googleSub: z.string().min(1),
  updatedAt: z.instanceof(Timestamp),
});

/**
 * Single message in a user's assistant session.
 */
export interface SessionMessage {
  role: "user" | "model";
  content: string;
  timestamp: Timestamp;
}

export const SessionMessageSchema = z.object({
  role: z.enum(["user", "model"]),
  content: z.string().min(1).max(16000),
  timestamp: z.instanceof(Timestamp),
});

/**
 * Firestore document: users/{userId}/sessions/{sessionId}
 */
export interface UserSession {
  messages: SessionMessage[];
  lastActiveAt: Timestamp;
}

export const UserSessionSchema = z.object({
  messages: z.array(SessionMessageSchema).max(100),
  lastActiveAt: z.instanceof(Timestamp),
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
  gmailEnabled: z.boolean(),
  calendarEnabled: z.boolean(),
  tasksEnabled: z.boolean(),
  familySharedEnabled: z.boolean(),
  systemPromptCustom: z.string().max(1000).optional(),
});
