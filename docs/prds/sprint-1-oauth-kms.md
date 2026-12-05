# PRD: Sprint 1 — Magic-Link Onboarding, Google OAuth & Cloud KMS Token Encryption

## 1. Problem & Goal
Family members need a zero-friction, passwordless way to configure their personal **Family AI Assistant** settings on a dedicated origin (`https://assistant.mytiktak.com`), connect their Google account with strictly read-only MVP scopes, and toggle which data sources (`gmailEnabled`, `calendarEnabled`, `tasksEnabled`, `familySharedEnabled`) the assistant may access—without ever exposing OAuth tokens to client-side code, browser storage, or Firestore client SDKs.

---

## 2. User Flows

### A. Single-Use WhatsApp Magic-Link Generation
1. A registered family member sends a settings/connect command (e.g., `הגדרות` / `connect` / `/settings`) via WhatsApp through the HMAC-authenticated `/proxy/whatsapp` endpoint.
2. **Rate Limiting & Invalidation:** Backend enforces a per-`userId` rate limit (max 3 magic links per 10 minutes) and invalidates/deletes any prior unused `magic_links` belonging to that `userId`.
3. Backend generates a cryptographically random 256-bit token (`crypto.randomBytes(32).toString('base64url')`), stores only its **SHA-256 hash** in Firestore (`magic_links/{tokenHash}`) with `userId`, `expiresAt = now + 10 minutes`, and `used = false`.
4. Backend sends the one-time URL **exclusively to the registered user's private WhatsApp chat** (never returned in an HTTP response to an unauthenticated caller), using a URL fragment so the token never hits server/proxy logs or `Referer` headers:
   `https://assistant.mytiktak.com/#token=<rawToken>`
5. Unauthenticated, expired (>10m), or already-used tokens are rejected with `401 Unauthorized` (generic error, no user enumeration).

### B. `HttpOnly` Portal Session Exchange & Logout
1. When the portal loads with `#token=<rawToken>`, client JS immediately extracts the token from `window.location.hash` and clears it with `history.replaceState(null, '', window.location.pathname)`.
2. **Explicit Button Click (No Auto-Redeem on Load):** To prevent link previewers/scanners from burning single-use tokens, the UI renders a **"Continue to Settings"** button that submits `POST /assistant/auth/verify` with `{ token }` and a valid `Origin` header.
3. Backend hashes `rawToken` with SHA-256, atomically checks in a Firestore transaction that `magic_links/{tokenHash}` exists, `used === false`, and `expiresAt > now`, then marks `used = true`.
4. Backend generates an opaque 256-bit session ID (`rawSessionId`), stores only its **SHA-256 hash** in `web_sessions/{sessionIdHash}` (`userId`, `expiresAt = now + 24 hours`, `createdAt`), and sets the Firebase Hosting-compatible cookie **`__session`**:
   - `HttpOnly; Secure; SameSite=Lax; Path=/`
   - *Note:* Firebase Hosting strips all cookies except `__session`, and `SameSite=Lax` allows top-level `GET` redirects from `accounts.google.com` to `/assistant/oauth/callback` while all state-changing `POST` endpoints enforce strict `Origin` header validation.
5. Subsequent portal requests (`GET /assistant/api/preferences`, `POST /assistant/api/preferences`, `GET /assistant/oauth/start`, `GET /assistant/oauth/callback`, `POST /assistant/oauth/disconnect`, `POST /assistant/auth/logout`) resolve `userId` **exclusively** by hashing the `__session` cookie and looking up `web_sessions/{sessionIdHash}`—never from request body/query `userId` parameters.
6. `POST /assistant/auth/logout` deletes `web_sessions/{sessionIdHash}` and clears the `__session` cookie.

### C. Google OAuth 2.0 Flow (PKCE) & Direct Cloud KMS Encryption
1. The portal prominently displays whose session is active (`displayName` and masked phone) before allowing Google connection.
2. User clicks **Connect Google Account** → navigates to `GET /assistant/oauth/start`.
3. Backend verifies `__session` (`sessionIdHash` → `userId`), generates:
   - A single-use cryptographic `state` token
   - A PKCE `code_verifier` and `S256` `code_challenge`
   Stores `{ stateHash, sessionIdHash, userId, codeVerifier, used: false, expiresAt: now + 10m }` in `oauth_states/{stateHash}`.
4. Backend redirects to Google OAuth 2.0 consent screen with `access_type=offline`, `prompt=consent`, `code_challenge`, `code_challenge_method=S256`, **without** `include_granted_scopes`, and requesting **strictly** the MVP read-only scope allowlist:
   - `openid`
   - `https://www.googleapis.com/auth/userinfo.email`
   - `https://www.googleapis.com/auth/userinfo.profile`
   - `https://www.googleapis.com/auth/gmail.readonly`
   - `https://www.googleapis.com/auth/calendar.readonly`
   - `https://www.googleapis.com/auth/tasks.readonly`
5. Google redirects to `/assistant/oauth/callback?code=...&state=...`.
6. Backend verifies:
   - Valid `__session` cookie (`sessionIdHash` + `userId`).
   - Atomically in a Firestore transaction: `oauth_states/{stateHash}` exists, `used === false`, `expiresAt > now`, and `state.sessionIdHash === currentSessionIdHash` and `state.userId === currentUserId`, then marks `used = true`.
   - Exchanges `code` + `code_verifier` for tokens with Google.
   - **Strict Scope Check:** Parses granted `scope`. If **any** non-allowlisted scope is present (e.g., `.write`, Drive), backend immediately calls Google's revocation endpoint (`https://oauth2.googleapis.com/revoke`), deletes any partial secret, and aborts with `403 Forbidden`.
   - **Partial Grant Handling:** If the user unchecked some optional read-only scopes (e.g., Gmail), backend records only the granted scopes and disables the corresponding preference toggles (`gmailEnabled`, `calendarEnabled`, `tasksEnabled`) in `users/{userId}/config/preferences`.
   - **ID Token & Account Binding:** Validates `id_token` (signature, `aud`, `iss`, `exp`), extracts `sub` (`googleSub`) and `email`. If `users/{userId}.expectedEmail` is preconfigured, verifies exact match (aborting and revoking if mismatched). Persists `googleSub` and sends a WhatsApp security notification confirming the Google account link.
7. **Direct Cloud KMS Encryption:** Backend encrypts `refresh_token` directly using **Google Cloud KMS** (`projects/familyai-assistant/locations/me-west1/keyRings/assistant-keyring/cryptoKeys/oauth-token-key`) via `encryptToken(plaintext, userId)` passing `userId` as `additionalAuthenticatedData` (AAD) so ciphertext cannot be copied between users.
   - IAM separation: only the Cloud Function runtime service account holding the decrypt role can decrypt; rotation and Cloud Audit Logs are enabled on `oauth-token-key`.
8. Backend persists `{ encryptedRefreshToken, scopes, googleSub, updatedAt }` to `users/{userId}/secrets/google_oauth` using Firebase Admin SDK. Plaintext tokens are **never** logged or returned to the client.
9. Backend redirects back to `https://assistant.mytiktak.com/?connected=1`.

### D. Account Disconnection & Member Removal
1. `POST /assistant/oauth/disconnect` (requires valid `__session` + `Origin` check):
   - Decrypts `encryptedRefreshToken` (if present) and revokes it with Google (`https://oauth2.googleapis.com/revoke`).
   - Deletes `users/{userId}/secrets/google_oauth`.
   - Resets `gmailEnabled`, `calendarEnabled`, and `tasksEnabled` to `false` in `users/{userId}/config/preferences`.
   - Invalidates all active `web_sessions` for `userId` (or keeps current session if initiated from UI, configurable; full revocation on family member removal).
2. **Family Member Removal:** Removing a `userId` from `families/{familyId}` triggers cleanup (revoking Google token, deleting `users/{userId}/secrets/google_oauth`, and deleting all `web_sessions` for that `userId`).

### E. Lightweight Settings Portal UI (`public/`)
1. Served from `public/` on `https://assistant.mytiktak.com` with:
   - `Referrer-Policy: no-referrer`
   - Strict `Content-Security-Policy` (no inline scripts, `frame-ancestors 'none'`).
2. Displays:
   - Active user identity banner (`displayName`, masked phone) to prevent magic-link mix-ups.
   - Explicit **"Continue to Settings"** button when `#token=` is present.
   - Google connection status (`Connected` / `Not Connected` + granted scopes) and **Connect / Disconnect Google** actions.
   - Toggle switches for `gmailEnabled`, `calendarEnabled`, `tasksEnabled` (disabled if respective scope was not granted), and `familySharedEnabled`, backed by `GET /assistant/api/preferences` and `POST /assistant/api/preferences` (validated with `UserPreferencesSchema`).
   - **Definition of `familySharedEnabled`:** Controls whether the assistant may read/write `family_shared/{familyId}/lists` and `family_shared/{familyId}/events` on this user's behalf. It **never** exposes any member's private Gmail, Calendar, or Tasks to other family members.

---

## 3. Firestore Schema & Rules Additions

### `magic_links/{tokenHash}` (Admin SDK ONLY)
- `userId`: `string`
- `expiresAt`: `Timestamp` (`now + 10m`)
- `used`: `boolean`
- `createdAt`: `Timestamp`

### `web_sessions/{sessionIdHash}` (Admin SDK ONLY)
- `userId`: `string`
- `expiresAt`: `Timestamp` (`now + 24h`)
- `createdAt`: `Timestamp`

### `oauth_states/{stateHash}` (Admin SDK ONLY)
- `userId`: `string`
- `sessionIdHash`: `string`
- `codeVerifier`: `string`
- `used`: `boolean`
- `expiresAt`: `Timestamp` (`now + 10m`)
- `createdAt`: `Timestamp`

### `users/{userId}` (Updates)
- `expectedEmail`: `string | null` (optional preconfigured Google email check)

### `users/{userId}/secrets/google_oauth` (Existing — Admin SDK ONLY)
- `encryptedRefreshToken`: `string` (Base64 Cloud KMS ciphertext with `additionalAuthenticatedData = userId`)
- `scopes`: `string[]` (strictly validated against `ALLOWED_OAUTH_SCOPES`)
- `googleSub`: `string` (verified Google `id_token` subject)
- `updatedAt`: `Timestamp`

---

## 4. Acceptance Criteria
1. **Magic Links & Rate Limiting:** Links use `#token=`, are redeemed only via `POST` after user click, expire in 10 minutes, invalidate prior unused links for the same `userId`, and rate-limit issuance (max 3 / 10m). Links are sent only via private WhatsApp chat.
2. **Cookie & Origin Security:** Session uses opaque 256-bit ID (hashed in `web_sessions/{sessionIdHash}`) in `__session` with `HttpOnly; Secure; SameSite=Lax; Path=/`, paired with strict `Origin` validation on all `POST` endpoints, `Referrer-Policy: no-referrer`, and strict CSP.
3. **PKCE, Single-Use State & Strict Scopes:** `/assistant/oauth/start` uses PKCE (`S256`), omits `include_granted_scopes`, and binds single-use `state` to `sessionIdHash`. `/assistant/oauth/callback` validates `id_token` (`sub`), revokes & aborts on any non-allowlisted scope, and disables toggles for ungranted optional scopes.
4. **Direct Cloud KMS Encryption with AAD:** `refresh_token` is encrypted via Cloud KMS `oauth-token-key` with `additionalAuthenticatedData: Buffer.from(userId)` before writing to `users/{userId}/secrets/google_oauth`. Plaintext tokens never appear in Firestore, HTTP responses, or logs.
5. **Disconnection & Log Sanitization:** `POST /assistant/oauth/disconnect` and `POST /assistant/auth/logout` cleanly revoke/delete secrets and sessions. HTTP/OAuth/KMS errors are sanitized before logging so headers, codes, or tokens never appear in Cloud Logging.
6. **Automated Security Tests:** Vitest suite verifies magic-link expiration/single-use/rate-limit, `__session` cookie flags & `Origin` enforcement, PKCE & `state` session binding, scope allowlist + revocation, KMS AAD encryption (mocked KMS client), disconnect/logout, and zero PII/token logging.

---

## 5. Abuse, Privacy & Operational Notes

| Threat Scenario | Attack Vector | Required Mitigation |
| :--- | :--- | :--- |
| **Magic-Link Replay / Scanner Burn** | Link previewer prefetches URL or attacker replays a leaked `?token=`. | Fragment `#token=`, `history.replaceState`, `Referrer-Policy: no-referrer`, explicit `POST` on button click, SHA-256 hash + atomic `used = true`. |
| **Magic-Link Mix-Up** | Attacker sends Victim the attacker's own magic link so Victim links Google to Attacker's profile. | Prominent session identity banner in UI, optional `expectedEmail` verification, and WhatsApp confirmation notification on link. |
| **OAuth CSRF / Code Interception** | Attacker injects their authorization code or intercepts callback. | PKCE (`S256`) + single-use `state` bound to `sessionIdHash` + `id_token` `sub` validation. |
| **Ciphertext Swapping** | Encrypted token copied from `users/A/secrets` to `users/B/secrets`. | Cloud KMS `additionalAuthenticatedData = userId` causes decryption to fail for any other `userId`. |
| **Scope Escalation / Token Leak** | Unallowlisted scopes or raw Axios/Gaxios error objects logged. | Immediate Google token revocation on forbidden scope; centralized error sanitizer stripping request/response headers and tokens. |

### Deferred to Later Sprints & Operational Constraints
- **Server-Side Toggle Enforcement & Prompt Injection (Sprint 2+):** Every Google Workspace and `family_shared` tool call in Sprint 2 will enforce `users/{userId}/config/preferences` server-side and isolate untrusted external data (`<external_untrusted_data>`) with reply/egress guardrails so malicious emails cannot exfiltrate data through assistant replies.
- **Google OAuth Verification & 7-Day Testing Expiry (Operational):** `gmail.readonly` is a restricted scope requiring Google OAuth verification (and CASA assessment for public External apps). While in **Testing** status (up to 100 test users), refresh tokens expire after **7 days**; the assistant must handle `invalid_grant` gracefully and prompt the user via WhatsApp to reconnect.
