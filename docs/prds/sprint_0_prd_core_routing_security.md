# PRD: Sprint 0 — Core Firestore Schema, Security Rules & TikTak WhatsApp Proxy Router

## 1. Problem & Goal
We need a zero-trust foundation for the **Family AI Assistant** (`familyai-assistant`) that supports:
1. Strict multi-tenant isolation for individual family members (`users/{userId}`) alongside a controlled shared family space (`family_shared/{familyId}`).
2. Coexistence on the existing TikTak WhatsApp Business number (`+972 55-507-0307`) so regular TikTak service ticket workflows remain uninterrupted, while family-only members and prefixed dual-user commands (`#` / `@ai`) route cleanly to the isolated `familyai-assistant` GCP backend.

---

## 2. User Flows

### A. Family-Only Member (e.g., Noy, parents)
1. Sends any WhatsApp message to the shared WhatsApp Business number.
2. TikTak's primary webhook checks its user table $\rightarrow$ number is not a TikTak service user $\rightarrow$ forwards the signed webhook payload to `familyai-assistant`'s `/proxy/whatsapp` endpoint.
3. `familyai-assistant` verifies the HMAC proxy signature, resolves `userId` by verified phone number, and processes the message in their private session.

### B. Dual User (Oren — TikTak + Family Assistant)
1. Sends a normal message $\rightarrow$ routes to the **TikTak** ticket system as usual (zero friction).
2. Sends a message starting with `#` (e.g., `# מה הלו"ז שלי מחר?`) $\rightarrow$ TikTak router strips the `#` prefix, opens/extends a 15-minute `assistant` routing state for Oren's phone number, and forwards the payload to `familyai-assistant`.
3. Follow-up messages within 15 minutes continue routing to `familyai-assistant` automatically until 15 minutes of inactivity pass or Oren sends `#tiktak` to switch back immediately.

### C. Web Settings & Onboarding (`https://mytiktak.com/assistant`)
1. User requests a connection link via WhatsApp $\rightarrow$ receives a short-lived (10-minute), single-use magic link.
2. Authenticates into an `HttpOnly`, `Secure`, `SameSite=Strict` session, connects Google OAuth (strictly `gmail.readonly`, `calendar.readonly`, `tasks.readonly`), and toggles tool permissions (`gmailEnabled`, `calendarEnabled`, `tasksEnabled`, `familySharedEnabled`).

---

## 3. Firestore Data Schema (`familyai-assistant`)

### `users/{userId}`
- `phoneE164`: `string` (indexed, unique lookup key, e.g., `+97250...`)
- `displayName`: `string`
- `familyId`: `string | null`
- `role`: `'admin' | 'member'`
- `createdAt`: `Timestamp`

### `users/{userId}/config/preferences`
- `gmailEnabled`: `boolean` (default: `false`)
- `calendarEnabled`: `boolean` (default: `false`)
- `tasksEnabled`: `boolean` (default: `false`)
- `familySharedEnabled`: `boolean` (default: `true`)
- `systemPromptCustom`: `string` (optional persona instructions)

### `users/{userId}/secrets/google_oauth`
> **Security Constraint:** Backend Admin SDK ONLY (`allow read, write: if false` in `firestore.rules`).
- `encryptedRefreshToken`: `string` (Base64 ciphertext encrypted via Cloud KMS `oauth-token-key`)
- `scopes`: `string[]` (validated against MVP read-only allowlist)
- `updatedAt`: `Timestamp`

### `users/{userId}/sessions/{sessionId}`
- `messages`: `Array<{ role: 'user' | 'model', content: string, timestamp: Timestamp }>` (capped/TTL-managed)
- `lastActiveAt`: `Timestamp`

### `families/{familyId}`
- `name`: `string`
- `memberIds`: `string[]` (array of `userId`s authorized for this family)

### `family_shared/{familyId}/lists/{listId}`
- `title`: `string` (e.g., `"רשימת קניות"`)
- `items`: `Array<{ id: string, text: string, addedBy: string, completed: boolean, updatedAt: Timestamp }>`

### `family_shared/{familyId}/events/{eventId}`
- `title`: `string`
- `startTime`: `Timestamp`
- `endTime`: `Timestamp`
- `createdBy`: `string`

---

## 4. Acceptance Criteria
1. `firestore.rules` denies all unauthenticated access by default and completely blocks client SDK reads/writes to `users/{userId}/secrets/{docId}`.
2. `/proxy/whatsapp` rejects any request missing a valid `X-Internal-Proxy-Sig` HMAC-SHA256 signature or with an `X-Timestamp` older than 60 seconds (`401 Unauthorized`).
3. Unknown phone numbers (neither TikTak nor registered in `familyai-assistant/users`) receive a safe, generic rejection or are silently ignored without leaking whether a phone number is registered.
4. No raw phone numbers, email contents, or OAuth tokens appear in Cloud Logging.

---

## 5. Abuse & Privacy Cases (Threat Modeling)

| Threat Scenario | Attack Vector | Required Mitigation |
| :--- | :--- | :--- |
| **Spoofed Internal Proxy Calls** | External attacker discovers the `familyai-assistant` Cloud Function URL and sends forged payloads impersonating a family member's phone number. | Require `X-Internal-Proxy-Sig` HMAC-SHA256 signature (`INTERNAL_PROXY_SECRET` in GCP Secret Manager) computed over `${timestamp}.${rawBody}` plus strict 60-second replay window validation. |
| **Cross-Family Member Data Leakage (IDOR)** | Family Member A asks the AI to read Family Member B's emails/tasks, or queries Firestore directly. | Backend resolves `userId` exclusively from the verified `from` phone number in the signed webhook; Google API clients instantiate per-request using only that `userId`'s KMS-decrypted token. `firestore.rules` enforces `request.auth.uid == userId` on all private subcollections. |
| **Prompt Injection via External Content** | Malicious email or calendar invite contains hidden instructions attempting to exfiltrate data or override system instructions. | Wrap all external Google Workspace data in `<external_untrusted_data>` XML tags; enforce strict MVP read-only scopes (`gmail.readonly`, `calendar.readonly`, `tasks.readonly`). |
| **Accidental Cross-Project Deployment** | Deploying rules or functions to the TikTak GCP project instead of `familyai-assistant`. | Enforced via the `compile-and-deploy` skill (`firebase use` safety gate) and isolated CLI project configuration. |