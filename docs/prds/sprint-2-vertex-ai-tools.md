# PRD: Sprint 2 — PWA Chat, Web Push, 30-Day Rolling Sessions & Vertex AI (`eu`) Tools

## 1. Problem & Goal
To eliminate Meta WhatsApp Business API policy risk (Jan 15, 2026 AI-chatbot ban) and protect TikTak's production number, the **Family AI Assistant** pivots to a **PWA-first** client on `https://assistant.mytiktak.com`:
1. **In-PWA Sign-In & 30-Day Rolling Sessions:** Authenticate directly inside the installed PWA via **Google Sign-In** (pre-approved `expectedEmail` allowlist) and optional **WebAuthn Passkeys**, using a **30-day rolling** `__session` cookie with remote logout and step-up re-authentication for sensitive actions.
2. **Authenticated Chat API & Web Push:** Replace `/proxy/whatsapp` + TikTak outbound relay with `POST /assistant/api/chat` (protected by `__session`, strict `Origin`, rate limits, `messageId` deduplication, and **Cloud Tasks**) plus per-device Web Push subscriptions (`users/{userId}/push_subscriptions/{deviceId}`) deleted on logout.
3. **Vertex AI (`eu` Multi-Region):** Run `gemini-4-hydrogen` in **`eu`** (no automatic fallback; omit `thinking_budget` / `MINIMAL` thinking).
4. **Two-Layer Tool Authorization & XSS/Exfiltration Defense:** Enforce preferences and scopes at both binding and executor level, wrap external data in JSON-escaped `<external_untrusted_data>`, strip **all** URLs from model replies, and render chat messages strictly via `textContent` (zero `innerHTML`).

---

## 2. Architecture & User Flows

### A. In-PWA Auth, 30-Day Rolling Sessions & Step-Up Re-Auth
1. **In-PWA Sign-In (iOS Home Screen Safe):** Because iOS Safari and an installed Home Screen PWA do not reliably share cookies, users sign in **inside the installed PWA** using **Google Sign-In** (`POST /assistant/auth/google`), verified against pre-approved `expectedEmail` entries in `users/{userId}`. Optional **WebAuthn Passkeys** (`users/{userId}/passkeys/{credId}`) provide fast biometric unlock/re-auth.
2. **30-Day Rolling `__session`:** `web_sessions/{sessionIdHash}` uses a **30-day rolling TTL** (`expiresAt` extended when `< 15` days remain), storing `lastAuthAt`, `deviceLabel`, and `createdAt`.
3. **Remote Logout & Step-Up Re-Auth:**
   - `POST /assistant/auth/logout-all` deletes all `web_sessions` and `push_subscriptions` for `userId`.
   - Sensitive actions (`POST /assistant/oauth/disconnect`, revoking other sessions) require `lastAuthAt` within the last **10 minutes** (step-up via Passkey or Google Sign-In).

### B. Authenticated Chat API, Deduplication & Async Cloud Tasks
1. `POST /assistant/api/chat` (requires valid `__session` + `Origin` check + per-`userId` rate limit, e.g., 20 messages/minute).
2. **Idempotency (`processed_messages/{messageId}`):** In a Firestore transaction, check if `processed_messages/{messageId}` exists. If so, return `200 { status: "duplicate" }`. Otherwise create it (`userId`, `createdAt`, `expiresAt = now + 7d`).
3. Appends the sanitized user message to `users/{userId}/sessions/active`, enqueues a Cloud Task targeting `processAssistantTurn` (`{ userId, messageId, text, timestamp }`), and returns `202 Accepted`.

### C. Per-User Turn Lock & Vertex AI (`eu` Multi-Region)
1. `processAssistantTurn` acquires a short-lived Firestore per-user turn lock (`users/{userId}/locks/turn`) so concurrent messages for the same `userId` execute sequentially.
2. **Model & Region:** Calls Vertex AI in **`eu`** multi-region (`VERTEX_LOCATION=eu`, no automatic fallback) using **`gemini-4-hydrogen`** (`VERTEX_MODEL_ID=gemini-4-hydrogen`), omitting `thinking_budget` and `MINIMAL` thinking config (which return HTTP 400).
   - *Data Residency Note:* Vertex AI ML processing occurs in `eu` (outside Israel), while Cloud Functions and Firestore remain in `me-west1`.

### D. Two-Layer Tool Authorization & Per-Request KMS Decryption
1. **Layer 1 (Dynamic Binding):** Reads `users/{userId}/config/preferences` and `users/{userId}/secrets/google_oauth` (`scopes`, `needsReconnect`). Binds only tools where `prefs.<tool>Enabled === true`, the matching `.readonly` scope is present, and `needsReconnect !== true`:
   - `search_gmail` / `read_gmail_thread` (`gmailEnabled` + `gmail.readonly`)
   - `list_calendar_events` (`calendarEnabled` + `calendar.readonly`)
   - `list_tasks` (`tasksEnabled` + `tasks.readonly`)
   - *Note:* `familySharedEnabled` has **no effect** until Sprint 3 when `family_shared` tools are introduced.
2. **Layer 2 (Executor Re-Check & Strict Args):** Inside every tool executor before executing any Google API call:
   - Re-read `preferences` and `secrets/google_oauth` to ensure toggles/connection haven't been revoked mid-turn.
   - Validate all tool arguments with `zod` (bounded `maxResults <= 10`, strict date/ID formats).
   - Cap the model tool-calling loop at **5 iterations max**.
3. **KMS AAD & `invalid_grant` vs. Transient Errors:**
   - Decrypt `refresh_token` per request via `decryptToken(encryptedRefreshToken, userId)` (`userId` as AAD); never cache plaintext tokens across requests.
   - On permanent `invalid_grant`, set `needsReconnect: true` on `users/{userId}/secrets/google_oauth` and surface a reconnect banner in the PWA. Transient 5xx/network errors do **not** set `needsReconnect`.

### E. Prompt Injection, XSS Prevention & Session Hygiene
1. **Escaped JSON inside `<external_untrusted_data>`:** Every Gmail, Calendar, and Tasks result is JSON-serialized and escaped (`<` → `\u003c`, `>` → `\u003e`) before wrapping in `<external_untrusted_data source="...">...</external_untrusted_data>`.
2. **Strip ALL URLs from Model Replies:** Before saving/delivering any model-generated text, strip **all** `http://` and `https://` URLs and markdown links/images (`[text](url)`, `![alt](url)`).
3. **XSS-Safe PWA Rendering:** The PWA renders all assistant replies strictly as plain text via `textContent` (zero `innerHTML`, zero clickable links).
4. **Session History Hygiene (`users/{userId}/sessions/active`):**
   - Persist **only** sanitized `user` and `model` text turns (never raw tool results or `<external_untrusted_data>` payloads).
   - Set a **30-day TTL** (`expiresAt = now + 30d`) on session records and purge on Google disconnect or member removal.

### F. Web Push Notifications (`push_subscriptions`)
- Authenticated PWA registers its Service Worker push subscription via `POST /assistant/api/push/subscribe` into `users/{userId}/push_subscriptions/{deviceId}` (bound to `sessionIdHash`, storing `endpoint`, `keys`, `updatedAt`).
- When `processAssistantTurn` completes a reply, it sends a **generic, zero-PII** Web Push notification (e.g., *"יש לך תשובה חדשה מהעוזר המשפחתי"*)—never placing email/calendar/message content in the push payload.
- **Cleanup on Logout / Removal:** `POST /assistant/auth/logout`, `logout-all`, and `onFamilyMemberRemoved` delete the associated `push_subscriptions` documents.

---

## 3. Acceptance Criteria
1. **In-PWA Auth & 30-Day Rolling Session:** Google Sign-In verifies pre-approved `expectedEmail`; `__session` uses 30-day rolling TTL; `logout-all` and step-up re-auth (<10m) are enforced.
2. **Authenticated Chat API & Push Lifecycle:** `POST /assistant/api/chat` enforces `__session`, `Origin`, rate limit, `messageId` deduplication, and Cloud Tasks; push subscriptions are deleted on logout and send zero-PII alerts.
3. **Vertex AI `eu` & Two-Layer Tools:** Uses `gemini-4-hydrogen` in `eu` (no fallback, no `thinking_budget`); both binding and executor re-check preferences/scopes; tool loop capped at 5 iterations.
4. **Prompt Injection, URL Stripping & XSS Defense:** External data is JSON-escaped in `<external_untrusted_data>`; all URLs are stripped from model replies; PWA renders via `textContent` only; `sessions/active` excludes raw tool results and purges on disconnect.
5. **Automated Security Tests (`sprint2.test.ts`):** Covers all above controls plus zero-PII `logAction` audit logging.
