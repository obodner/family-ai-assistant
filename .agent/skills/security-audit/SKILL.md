---
name: security-audit
description: Audits new or modified code against OWASP Top 10, OWASP LLM Top 10, GCP KMS encryption standards, and strict MVP read-only scope rules before completing any coding task.
---

# Security & Privacy Code Audit Skill

Run this checklist on EVERY file created or modified in the `family-ai-assistant` repository before finalizing your response.

## Audit Checklist

### 1. OAuth & Encryption Compliance
- [ ] **KMS Envelope Encryption:** Verify that no plaintext `access_token` or `refresh_token` is ever written to Firestore. All token persistence must pass through the Cloud KMS `encryptToken()` helper.
- [ ] **Scoped OAuth Permissions:** Verify that Google OAuth configuration and API clients strictly request and use ONLY:
  - `https://www.googleapis.com/auth/gmail.readonly` (Gmail remains strictly read-only)
  - `https://www.googleapis.com/auth/calendar.readonly` (or `https://www.googleapis.com/auth/calendar.events` when user enables `act` level)
  - `https://www.googleapis.com/auth/tasks.readonly` (or `https://www.googleapis.com/auth/tasks` when user enables `act` level)
  - `https://www.googleapis.com/auth/drive.file` (for Sprint 1: Drive Workspace — strictly limited to app-created or user-selected workspace files)
  - `openid`, `email`, `profile` (`userinfo.email`, `userinfo.profile`)
- [ ] **Forbidden Scopes:** Flag and reject any reference to broad Google Drive scopes (`drive`, `drive.readonly`, `drive.metadata*`), `gmail.send`, `gmail.compose`, or full `calendar` ACL scopes.

### 2. Tenant Isolation & Family Space Boundaries
- [ ] **User Scoping:** Every database query under `users/{userId}` and every Google API tool call must resolve `userId` from the verified WhatsApp phone number or verified `HttpOnly` session cookie — NEVER from unvalidated request body parameters.
- [ ] **Family Shared ACL:** Any read/write operation on `family_shared/{familyId}` must verify that `userId` is an active member of `familyId` before executing.

### 3. Prompt Injection & LLM Safety
- [ ] **Untrusted Data Isolation:** All content retrieved from Gmail (`subject`, `snippet`, `body`), Calendar (`summary`, `description`), Tasks (`title`, `notes`), and Drive (`name`, `content`) MUST be wrapped in `<external_untrusted_data source="...">...</external_untrusted_data>` tags before entering the Vertex AI prompt context.
- [ ] **Dynamic Tool Binding:** Verify that the LLM initialization reads `users/{userId}/config` and binds ONLY the tools explicitly enabled by that user (`gmailEnabled`, `calendarEnabled`, `tasksEnabled`, `driveEnabled`, `familySharedEnabled`).

### 4. Endpoint & Logging Hygiene
- [ ] **Input Validation:** Every HTTP endpoint / Cloud Function must validate incoming payloads using `zod` schemas.
- [ ] **Signature Verification:**
  - Direct Meta webhooks must validate `X-Hub-Signature-256`.
  - Forwarded requests from the TikTak router must validate `X-Internal-Proxy-Sig` (HMAC-SHA256) and reject timestamps older than 60 seconds.
- [ ] **Zero PII Logging:** Ensure `console.log`, `console.error`, and Cloud Logger calls do NOT output email contents, calendar events, task details, raw phone numbers, or OAuth tokens.

## Output Format
If any check fails, fix the code immediately before concluding. Report a concise **Security Audit Passed** summary listing the verified controls.