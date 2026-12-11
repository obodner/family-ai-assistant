# PRD: Dedicated Google Drive Workspace (`drive.file` + Google Picker)

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Status:** Approved (Option B — Hybrid Docs/Settings) · **Date:** 2026-12-11

---

## 1. Problem & Goal

Users of **TikTak AI Assistant** (`mytiktak.com/assistant`) want the assistant to create, read, summarize, and update their Google Sheets, Docs, and Slides—without granting broad access to their entire personal Google Drive.

**Goal:** Provision a dedicated, isolated **`TikTak AI Assistant`** folder in each user's Google Drive using strictly the per-file `https://www.googleapis.com/auth/drive.file` OAuth scope paired with the native **Google Picker**, plus human-in-the-loop (`pending_actions`) confirmation for all Drive write/edit operations.

---

## 2. User Flows

### Flow 1: OAuth Connection & Automatic Workspace Folder Provisioning
1. In the **TikTak AI Assistant** PWA (`mytiktak.com/assistant`), the user enables Google Drive (`read` or `act`) and connects/reconnects their Google account.
2. OAuth requests `https://www.googleapis.com/auth/drive.file` alongside existing allowed scopes (never `drive` or `drive.readonly`).
3. On successful OAuth callback (and lazily/idempotently on first Drive action if missing), the backend checks whether `TikTak AI Assistant` exists in the user's Drive (created by the app, non-trashed). If not, it creates the folder in Drive root and saves `driveWorkspaceFolderId` in `users/{userId}/config/preferences`.

### Flow 2: Granting Access to Existing Files via Google Picker (Option B — Hybrid Layout)
1. **⚙️ הגדרות (Settings Tab):** Hosts the **Google Drive** permission level selector (`כבוי` / `קריאה בלבד` / `קריאה + יצירה/עדכון (באישור)`), OAuth upgrade link (`?upgrade=drive_file`), and a quick **"נהל קבצים ←"** shortcut link that jumps straight to the Drive section in **📁 מסמכים**.
2. **📁 מסמכים (Docs Tab):** Hosts a dedicated **"קבצי Google Drive"** section above **"מסמכי מחקר ושמורים"**, listing all authorized files in `users/{userId}/drive_files` (or showing a compact CTA to connect/enable Drive in Settings if not yet active).
3. User clicks **"+ הוסף קובץ לעוזר" (Add File to Assistant)** in the Drive section.
4. PWA calls `POST /assistant/api/drive/picker-token` (cookie + `Origin` CSRF verified) to obtain a short-lived OAuth `access_token`, `apiKey`, and GCP `appId` (with `Cache-Control: no-store`).
5. PWA launches the native **Google Picker** filtered strictly to Google Sheets, Google Docs, and Google Slides (`setAppId(appId)` so Google grants `drive.file` access to the selected file(s)).
6. On selection, PWA sends `{ fileIds }` to `POST /assistant/api/drive/files/attach`.
7. Backend verifies each file via Drive API `files.get` (confirming `drive.file` authorization and allowed MIME type), links the file into the `TikTak AI Assistant` folder via `files.update({ addParents: folderId })` (preserving existing parents), and saves its metadata in `users/{userId}/drive_files/{fileId}`.
8. The file immediately appears in **"קבצי Google Drive"** under **📁 מסמכים**.

### Flow 3: Chat-First Viewing, Reading & Summarizing Files
- **Primary Chat Experience:** Users primarily interact with Drive files via natural-language chat queries (e.g., *"מה הסכום הכולל בגיליון התקציב?"* or *"תסכם את מסמך תכנון הטיול"*).
  - Assistant calls `list_drive_files` and `read_drive_file` (bounded extraction via Sheets API v4, Docs API v1, or Slides API v1).
  - Extracted content is wrapped in `<external_untrusted_data source="gdrive">...</external_untrusted_data>` before entering Vertex AI.
- **PWA Docs Tab (`📁 מסמכים`):** Each item under **"קבצי Google Drive"** displays its title, type icon (Sheet / Doc / Slide), last updated timestamp, **"פתח ב-Google" (Open in Google)** external link (`webViewLink`), and a **הסר (Remove)** button.

### Flow 4: Chat-First Creating & Editing Files (Human-in-the-Loop Confirmation)
- **Create:** User asks *"צור גיליון הוצאות חדש"* or *"צור מסמך סיכום פגישה"*.
- **Edit:** User asks *"הוסף 150 ש"ח למכולת בגיליון ההוצאות"* or *"הוסף נקודה למסמך סיכום הפגישה"*.
- **Confirmation Gate:** Both `create_drive_file` and `update_drive_file` create a `pending_actions/{actionId}` record (15-min TTL, canonical payload hash) and display a preview card in the PWA chat showing the target file and exact proposed change.
- Nothing is written to Google Drive until the user explicitly taps **אשר (Approve)** (`POST /assistant/api/actions/:actionId/confirm`).
- On confirmation:
  - New files are created inside `parents: [driveWorkspaceFolderId]` and automatically registered in `users/{userId}/drive_files/{fileId}`.
  - Edits apply the validated Sheets/Docs/Slides API mutation strictly to an authorized `fileId`.
  - The confirmation message in chat includes the file's clickable `webViewLink` so the user can jump straight to Google if desired.

### Flow 5: Revoking / Removing File Access
1. User clicks **הסר (Remove)** on a file in **Manage Assistant Files**.
2. PWA calls `DELETE /assistant/api/drive/files/:fileId` (cookie + `Origin` CSRF verified).
3. Backend removes `driveWorkspaceFolderId` from the file's parents (if it was the file's only parent, adds `root` first so the original file is never orphaned or deleted), and deletes `users/{userId}/drive_files/{fileId}` from Firestore.
4. The assistant can no longer list, read, or edit that file.

---

## 3. Data & Permissions Scope

- **Google OAuth Scope:**
  - Adds **`https://www.googleapis.com/auth/drive.file`** to `ALLOWED_OAUTH_SCOPES`.
  - Works natively with Drive v3, Sheets v4, Docs v1, and Slides v1 for app-created and Picker-selected files.
  - **Strictly forbidden:** `drive`, `drive.readonly`, `drive.metadata*`, `spreadsheets`, `documents`, `presentations`.
- **Firestore Paths & Rules (`firestore.rules`):**
  - `users/{userId}/config/preferences` (existing): add `driveEnabled: boolean`, `driveLevel?: "off" | "read" | "act"`, `driveWorkspaceFolderId?: string`.
  - `users/{userId}/drive_files/{fileId}` (new): `allow read: if isOwner(userId); allow write: if false;` (Admin SDK write-only). Stores `{ fileId, name, mimeType, webViewLink, modifiedTime, source: "picked" | "created", addedAt }`.
  - `pending_actions/{actionId}` (existing, Admin SDK only): extend `PendingActionTool` union with `"create_drive_file"` and `"update_drive_file"`.
- **Family Space Impact:** Strictly private per-user (`users/{userId}`). Does **not** touch `family_shared/{familyId}`.
- **User Config Toggle:** Controlled by `driveLevel` (`"off" | "read" | "act"`) and `driveEnabled` in `users/{userId}/config/preferences`:
  - `"off"` → zero Drive tools bound.
  - `"read"` → `list_drive_files`, `read_drive_file` only.
  - `"act"` → read tools + `create_drive_file`, `update_drive_file` (gated via `pending_actions`).
- **CSP & Env Config:**
  - New env/secret vars: `GOOGLE_PICKER_API_KEY` (browser-restricted to Picker API + `mytiktak.com` referrer) and `GOOGLE_CLOUD_APP_ID` (GCP Project Number).
  - Update PWA CSP headers to allow `https://apis.google.com` (script) and `https://docs.google.com` (frame) for Google Picker.

---

## 4. Acceptance Criteria

1. **OAuth & Provisioning:** Connecting Google with Drive enabled requests `drive.file` (never `drive` / `drive.readonly`), creates `TikTak AI Assistant` folder once, and saves `driveWorkspaceFolderId` in `users/{userId}/config/preferences`.
2. **Picker Attach:** Selecting a Google Sheet, Doc, or Slide in Google Picker verifies authorization via Drive API, adds `driveWorkspaceFolderId` as parent, and lists the file in **Manage Assistant Files** with title, type icon, last updated time, and **Open in Google** link.
3. **Read & Summarize:** Asking about an authorized Sheet/Doc/Slide reads its content, wraps it in `<external_untrusted_data source="gdrive">`, and returns an accurate answer in PWA chat.
4. **Confirmed Create & Edit:** Asking to create or update a file creates a `pending_actions` preview card; Drive is mutated **only** after explicit user confirmation. New files land inside `TikTak AI Assistant`.
5. **Remove Access:** Removing a file in the PWA detaches it from `TikTak AI Assistant` without deleting the user's original Drive file, and removes it from `users/{userId}/drive_files`.
6. **Toggle Enforcement:** Setting `driveLevel: "off"` unbinds all Drive tools; setting `"read"` unbinds create/update tools.

---

## 5. Abuse & Privacy Cases

| Threat Scenario | Required Mitigation |
|---|---|
| **Broad Drive Exposure** | Never request `drive` or `drive.readonly`. `validateGrantedScopes()` rejects any non-allowlisted scope and immediately revokes the token. |
| **Cross-Tenant / IDOR File Access** | All `/api/drive/*` endpoints and AI tools resolve `userId` strictly from the verified `HttpOnly` session cookie. `read_drive_file` and `update_drive_file` verify `fileId` exists in `users/{userId}/drive_files` before calling Google APIs using `userId`'s own KMS-decrypted token. |
| **Prompt Injection via Sheet/Doc/Slide** | Wrap all file titles and extracted text in `<external_untrusted_data source="gdrive">...</external_untrusted_data>`. Set `readExternalData = true` on the turn (blocking `create_routine` / `propose_memory`). All Drive writes require human-confirmed `pending_actions` with canonical payload hashing. |
| **Picker Token Leakage** | `POST /assistant/api/drive/picker-token` requires valid session + `Origin` CSRF check, returns only a short-lived `access_token` (never `refresh_token`), sets `Cache-Control: no-store`, and never logs token values. |
| **Unsupported / Malicious File Types** | `POST /assistant/api/drive/files/attach` enforces a strict MIME allowlist (`spreadsheet`, `document`, `presentation`) and caps authorized files per user (e.g., 50 files) and read payload size (15,000 chars). |
| **Accidental File Deletion on Remove** | Removing a file never calls `files.delete`; it only detaches `driveWorkspaceFolderId` (ensuring `root` parent exists if it was the sole parent) and deletes the Firestore reference. |
| **PII in Logs** | `logAction()` logs only `userId`, opaque `fileId` hash or count, `mimeType`, and operation status—never file names, contents, or tokens. |
