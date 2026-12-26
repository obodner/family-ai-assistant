import * as logger from "firebase-functions/logger";

export type AuditEvent =
  | "whatsapp.message.accepted"
  | "whatsapp.message.ignored"
  | "whatsapp.message.rejected"
  | "auth.magic_link.issued"
  | "auth.magic_link.rate_limited"
  | "auth.magic_link.verified"
  | "auth.magic_link.rejected"
  | "auth.google_signin"
  | "auth.logout"
  | "auth.logout_all"
  | "auth.step_up_required"
  | "oauth.started"
  | "oauth.connected"
  | "oauth.rejected"
  | "oauth.disconnected"
  | "oauth.token_expired"
  | "oauth.scope_reduced"
  | "prefs.updated"
  | "family.member_removed"
  | "chat.message.enqueued"
  | "chat.message.duplicate"
  | "chat.message.rate_limited"
  | "chat.message.daily_limit"
  | "chat.message.cancelled"
  | "chat.cleared"
  | "llm.turn.completed"
  | "llm.turn.duplicate_skipped"
  | "tool.executed"
  | "tool.blocked"
  | "tool.error"
  | "calendar.invites.sent"
  | "calendar.invites.rate_limited"
  | "action.proposed"
  | "action.approved"
  | "action.rejected"
  | "action.executed"
  | "voice.transcribed"
  | "voice.rejected"
  | "research.proposed"
  | "research.started"
  | "research.completed"
  | "research.failed"
  | "document.updated"
  | "document.deleted"
  | "routine.created"
  | "routine.updated"
  | "routine.deleted"
  | "routine.executed"
  | "routine.skipped"
  | "routine.failed"
  | "push.subscribed"
  | "push.sent"
  | "memory.proposed"
  | "memory.saved"
  | "memory.deleted"
  | "memory.purged_all"
  | "drive.folder_provisioned"
  | "receipt_batch.extracted"
  | "receipt_batch.approved"
  | "gmail_research.proposed"
  | "gmail_research.started"
  | "gmail_research.completed"
  | "drive.file_created"
  | "drive.file_updated"
  | "drive.picker_token_issued"
  | "drive.picker_token_failed"
  | "drive.add_parent_failed"
  | "drive.files_attached"
  | "drive.attach_failed"
  | "drive.expense_receipt_saved"
  | "drive.expenses_folder_cleared"
  | "drive.expenses_folder_set"
  | "drive.expenses_folder_error"
  | "drive.detach_parent_warning"
  | "drive.file_removed"
  | "trace.source_previewed"
  | "trace.purged_all"
  | "budget.threshold_crossed"
  | "space.created"
  | "space.updated"
  | "space.record_status_set"
  | "space.record_acknowledged"
  | "space.price_change_resolved"
  | "space.record_added"
  | "space.record_updated"
  | "space.record_upserted"
  | "space.pause_changed"
  | "space.deleted"
  | "space.scan_started"
  | "space.scan_completed"
  | "space.scan_failed"
  | "space.sync_completed"
  | "space.sync_auth_expired"
  | "space.alert_sent"
  | "space.routine_opted_in"
  | "space.daily_check_completed"
  | "space.promoted_from_routine";

export interface AuditMetadata {
  userId?: string;
  messageId?: string;
  actionId?: string;
  jobId?: string;
  docId?: string;
  routineId?: string;
  memoryId?: string;
  spaceId?: string;
  recordId?: string;
  scope?: string;
  recordStatus?: string;
  target?: string;
  decision?: string;
  outcome?: string;
  isPaused?: boolean;
  linkedRoutineAction?: string;
  runKey?: string;
  durationSec?: number;
  byteSize?: number;
  hasAttachment?: boolean;
  mimeType?: string;
  routingMode?: string;
  statusCode?: number;
  reason?: string;
  model?: string;
  toolName?: string;
  boundTools?: string[];
  toolCallsCount?: number;
  resultCount?: number;
  attachedCount?: number;
  skippedCount?: number;
  batchId?: string;
  source?: string;
  approvedCount?: number;
  failedCount?: number;
  summary?: {
    total: number;
    valid: number;
    duplicate: number;
    needsReview: number;
    watchdogAlerts: number;
  };
  operation?: string;
  durationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  estimatedCostNis?: number;
  grantedScopes?: string[];
  preferences?: {
    gmailEnabled: boolean;
    calendarEnabled: boolean;
    tasksEnabled: boolean;
    driveEnabled?: boolean;
    familySharedEnabled: boolean;
  };
}

/**
 * Emits a structured, zero-PII audit log entry to Cloud Logging.
 * Never pass raw phone numbers, emails, message bodies, or tokens.
 *
 * @param {AuditEvent} event Canonical dot-delimited event name.
 * @param {AuditMetadata} metadata Non-PII operational metadata.
 * @param {"info" | "warn"} level Log severity level.
 */
export function logAction(
  event: AuditEvent,
  metadata: AuditMetadata = {},
  level: "info" | "warn" = "info"
): void {
  const payload = {
    event,
    timestamp: new Date().toISOString(),
    ...metadata,
  };
  if (level === "warn") {
    logger.warn(event, payload);
  } else {
    logger.info(event, payload);
  }
}
