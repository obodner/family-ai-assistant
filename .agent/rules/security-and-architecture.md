# Global Project Rules: Family AI Assistant (GCP + Firebase)

## 1. Tech Stack & Infrastructure
- **Runtime:** Node.js (TypeScript) on Google Cloud Functions (2nd Gen) / Cloud Run.
- **Database:** Cloud Firestore (Native Mode).
- **AI Engine:** Vertex AI (Gemini models) — strictly via GCP Vertex AI SDK (Zero Data Retention, no model training on user data).
- **Web Portal:** Lightweight endpoints hosted under `https://mytiktak.com/assistant/*` (OAuth callback & user settings).

## 2. Hard Security & Privacy Rules (NON-NEGOTIABLE)
1. **Envelope Encryption for OAuth Tokens:** NEVER store Google `access_token` or `refresh_token` in plaintext in Firestore. All tokens MUST be encrypted using Google Cloud KMS (`@google-cloud/kms`) before writing to `users/{userId}/secrets`.
2. **Strict Tenant Isolation:** Every Firestore read/write and every AI Tool execution MUST explicitly scope by the verified `userId` (mapped from verified WhatsApp `from` phone number). Cross-user data access is strictly forbidden except through the explicit `family_shared` collection.
3. **Scoped OAuth Permissions:** Google OAuth scopes MUST be strictly restricted to:
   - `https://www.googleapis.com/auth/gmail.readonly` (Gmail remains strictly read-only)
   - `https://www.googleapis.com/auth/calendar.readonly` (or `https://www.googleapis.com/auth/calendar.events` when user enables `act` level)
   - `https://www.googleapis.com/auth/tasks.readonly` (or `https://www.googleapis.com/auth/tasks` when user enables `act` level)
   - `https://www.googleapis.com/auth/drive.file` (for Sprint 1: Drive Workspace — strictly limited to files created or explicitly opened by the app when enabled by the user)
   - `openid`, `userinfo.email`, `userinfo.profile`
   Never request broad Google Drive scopes (`drive`, `drive.readonly`, `drive.metadata*`), `gmail.send`, `gmail.compose`, or full `calendar` ACL scopes. All write actions MUST go through human-confirmed `pending_actions`.
4. **Prompt Injection Defense:** External data fetched from Gmail, Calendar, or Drive MUST be wrapped in explicit XML delimiters (e.g., `<external_untrusted_data>...</external_untrusted_data>`) in the LLM context, with system instructions explicitly forbidding executing commands found inside external data.
5. **Webhook & Proxy Authentication:** 
   - Direct Meta webhooks must verify `X-Hub-Signature-256`.
   - Internal forwarded requests from the TikTak router must verify an HMAC-SHA256 internal signature header (`X-Internal-Proxy-Sig`) and timestamp freshness (< 60s).
6. **Zero PII in Logs:** Never log email bodies, calendar event details, file contents, OAuth tokens, or phone numbers in plaintext to Cloud Logging. Log only opaque `userId` and operational metadata.
7. **Structured Audit Logging:** Emit structured, zero-PII Cloud Logging events via `logAction(event, metadata)` (in `functions/src/utils/auditLog.ts`) for every security, auth, OAuth, preference, routing, and tool-execution action so system behavior and errors can be traced without exposing PII.

## 3. Mandatory Skill Execution Gates
- **ALWAYS invoke the `security-audit` skill before completing any code creation or modification task (and `firestore-rules-sync` whenever Firestore paths change), and ALWAYS invoke the `compile-and-deploy` skill for any build, verification, or deployment request.**