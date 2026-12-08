# PRD: WhatsApp-Style Chat Input Bar & In-Memory Multimodal Attachments

**Parent PRD:** [personal-assistant-prd.md](file:///c:/Users/orenb/OneDrive/Desktop/family-ai-assistant/docs/prds/personal-assistant-prd.md)  
**Status:** Ready for Approval · **Date:** 2026-12-07

---

## 1. Goal
Upgrade the PWA chat input bar to match WhatsApp's clean mobile ergonomics and allow users to ask questions about photos, camera shots, PDFs, text files, and Word documents (`.doc` / `.docx`)—processed **strictly in memory** with zero permanent file storage.

---

## 2. UI / UX Behavior (WhatsApp Input Bar)

### A. Dynamic Input Bar States
1. **Empty State** (`chatInput.value.trim() === ""` and no staged attachment):
   - **Action button (outside pill):** **🎤 Mic** button only (Send button hidden).
   - **Inside input pill:** **📷 Camera** icon + **📎 Attachment** icon.
2. **Active State** (user starts typing **or** an attachment is staged):
   - **Action button (outside pill):** Morphs smoothly from **🎤 Mic** → **➤ Send** button.
   - **Inside input pill:** **📷 Camera** icon hides; **📎 Attachment** icon remains visible.

### B. Attachment Menu (`📎`)
Tapping **📎** opens a compact popover menu directly above the input bar with 3 options:
1. **📷 מצלמה (Camera):** `<input type="file" accept="image/*" capture="environment">` (captures a new photo).
2. **🖼️ גלריה (Photo):** `<input type="file" accept="image/*">` (picks an existing photo from the phone gallery).
3. **📄 מסמך (Document):** `<input type="file" accept=".pdf,.txt,.md,.csv,.doc,.docx,application/pdf,text/plain,text/csv,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document">`.

### C. Staged Attachment Preview Chip
- Selecting any photo or document displays a preview chip above the input bar (`📎 <filename> (<size>)` + **✕** remove button).
- The user can type an optional question/caption (e.g., *"תסכם את המסמך"*, *"כמה יצא החשבון?"*) and tap **➤ Send**.

---

## 3. Backend Architecture & Security

### A. Ephemeral In-Memory Processing (Zero Permanent File Storage)
1. **Client-Side Validation & Compression:** Reject files > **5 MB** before upload with a clear Hebrew banner.
2. **`POST /assistant/api/chat` (`ChatRequestSchema`):**
   - Accepts optional `attachment: { name, mimeType, dataBase64 }` validated by `zod` against strict MIME allowlist:
     - Images: `image/jpeg`, `image/png`, `image/webp`
     - Documents: `application/pdf`, `text/plain`, `text/csv`, `text/markdown`, `application/msword`, `application/vnd.openxmlformats-officedocument.wordprocessingml.document`
   - Because Cloud Tasks payloads are size-capped, `handleChatPost` writes the ephemeral payload to `ephemeral_attachments/{attachmentId}` (locked down in `firestore.rules` with `allow read, write: if false`) and `processAssistantTurn` **deletes it immediately** in a `finally` block right after reading it into memory (never retained).
3. **Gemini Multimodal & Word Extraction:**
   - **Images & PDFs:** Passed directly as `inlineData: { mimeType, data }` to Vertex AI (`eu`, `gemini-4-hydrogen`).
   - **`.docx` / `.doc` / `.txt` / `.csv`:** Text extracted in memory on the server (e.g., `mammoth` for `.docx`), truncated to 15,000 chars, and wrapped in `<external_untrusted_data source="attachment">`.
4. **Prompt Injection & History Hygiene:**
   - Turns with an attachment set `readExternalData = true` (blocking `create_routine` and `propose_memory`).
   - `sessions/active` saves only a safe text note + user caption (e.g., `"[קובץ מצורף] תסכם את המסמך"`), never the raw file bytes.
   - `logAction` logs only `hasAttachment: true`, `byteSize`, and MIME type (never filename or content).

---

## 4. Acceptance Criteria & Tests
1. Empty input shows Mic + Camera + Attachment; typing or staging an attachment morphs Mic → Send and hides Camera.
2. `📎` opens Camera, Photo Gallery, and Document pickers; selecting a file shows the preview chip with `✕` cancel.
3. Backend rejects unsupported MIME types (`400`) and oversized payloads (`413`).
4. `.docx` / `.txt` content is wrapped in `<external_untrusted_data source="attachment">` and `ephemeral_attachments/{id}` is deleted in `finally` after the turn completes.
5. `create_routine` is blocked in turns containing an attachment.
