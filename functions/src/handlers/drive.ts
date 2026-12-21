import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {OAuth2Client} from "google-auth-library";
import {
  AddExpenseReceiptPayloadSchema,
  ALLOWED_DRIVE_MIMES,
  AllowedDriveMime,
  AttachDriveFilesRequestSchema,
  CreateDriveFilePayloadSchema,
  DRIVE_MIME_DOC,
  DRIVE_MIME_FOLDER,
  DRIVE_MIME_SHEET,
  DRIVE_MIME_SLIDES,
  DriveFileIdSchema,
  DriveFileType,
  EphemeralAttachmentDoc,
  GoogleOAuthSecret,
  SetExpensesFolderRequestSchema,
  UpdateDriveFilePayloadSchema,
  UserDriveFileDoc,
  UserPreferences,
} from "../types/schema.js";
import {
  extractYearFromDate,
  sanitizeDriveFileName,
  sanitizeSheetCellValue,
} from "../utils/expenseCategories.js";
import {logAction} from "../utils/auditLog.js";
import {decryptToken, KmsClientLike} from "../utils/kms.js";
import {sanitizeError} from "../utils/sanitize.js";
import {
  getAllowedOrigins,
  MagicLinkDeps,
  resolveSession,
  verifyAllowedOrigin,
} from "./magicLink.js";

export const DRIVE_FILE_SCOPE = "https://www.googleapis.com/auth/drive.file";
export const DRIVE_WORKSPACE_FOLDER_NAME = "TikTak AI Assistant";
export const MAX_AUTHORIZED_DRIVE_FILES = 50;
export const MAX_DRIVE_CONTENT_CHARS = 15000;

export interface DriveApiDeps extends MagicLinkDeps {
  db: Firestore;
  clientId: string;
  clientSecret: string;
  pickerApiKey?: string;
  cloudAppId?: string;
  kmsClient?: KmsClientLike;
  fetchFn?: typeof fetch;
  getAccessToken?: (refreshToken: string) => Promise<string>;
}

/**
 * Maps a Google Workspace MIME type to our short fileType enum.
 * @param {string} mimeType Drive MIME type.
 * @return {DriveFileType | null} Short fileType or null if unsupported.
 */
export function mimeTypeToFileType(mimeType: string): DriveFileType | null {
  if (mimeType === DRIVE_MIME_SHEET) return "sheet";
  if (mimeType === DRIVE_MIME_DOC) return "doc";
  if (mimeType === DRIVE_MIME_SLIDES) return "slides";
  return null;
}

/**
 * Maps our short fileType enum to a Google Workspace MIME type.
 * @param {DriveFileType} fileType Short fileType.
 * @return {AllowedDriveMime} Corresponding Google Workspace MIME type.
 */
export function fileTypeToMimeType(fileType: DriveFileType): AllowedDriveMime {
  if (fileType === "sheet") return DRIVE_MIME_SHEET;
  if (fileType === "doc") return DRIVE_MIME_DOC;
  return DRIVE_MIME_SLIDES;
}

/**
 * Resolves a fresh OAuth access token for a user who has granted drive.file.
 * @param {DriveApiDeps} deps Drive API dependencies.
 * @param {string} userId Verified owner userId.
 * @return {Promise<object>} Resolved access token and user preferences.
 */
export async function resolveDriveAccessToken(
  deps: DriveApiDeps,
  userId: string
): Promise<{accessToken: string; prefs: Partial<UserPreferences>}> {
  const userRef = deps.db.collection("users").doc(userId);
  const [prefSnap, secretSnap] = await Promise.all([
    userRef.collection("config").doc("preferences").get(),
    userRef.collection("secrets").doc("google_oauth").get(),
  ]);

  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const secret = secretSnap.exists ?
    (secretSnap.data() as GoogleOAuthSecret) :
    null;

  if (!secret || secret.needsReconnect || !secret.encryptedRefreshToken) {
    throw new Error("NEEDS_RECONNECT");
  }
  if (!secret.scopes.includes(DRIVE_FILE_SCOPE as never)) {
    throw new Error("DRIVE_SCOPE_MISSING");
  }

  const refreshToken = await decryptToken(
    secret.encryptedRefreshToken,
    userId,
    deps.kmsClient
  );

  let accessToken = "";
  if (deps.getAccessToken) {
    accessToken = await deps.getAccessToken(refreshToken);
  } else {
    const client = new OAuth2Client(deps.clientId, deps.clientSecret);
    client.setCredentials({refresh_token: refreshToken});
    const tokenRes = await client.getAccessToken();
    accessToken = tokenRes.token || "";
  }
  if (!accessToken) {
    throw new Error("EMPTY_ACCESS_TOKEN");
  }
  return {accessToken, prefs};
}

/**
 * Idempotently ensures the dedicated "TikTak AI Assistant" folder exists in the
 * user's Google Drive root and stores its folderId in config/preferences.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} accessToken Short-lived Google OAuth access token.
 * @param {Function} fetchImpl Fetch implementation.
 * @param {string} [cachedFolderId] Existing folderId from preferences.
 * @return {Promise<string>} Verified or newly created folderId.
 */
export async function ensureWorkspaceFolder(
  db: Firestore,
  userId: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
  cachedFolderId?: string
): Promise<string> {
  const authHeaders = {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  // 1. Verify cached folderId if present
  if (cachedFolderId) {
    const checkRes = await fetchImpl(
      "https://www.googleapis.com/drive/v3/files/" +
        `${encodeURIComponent(cachedFolderId)}?fields=id,trashed`,
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (checkRes.ok) {
      const meta = (await checkRes.json()) as {id?: string; trashed?: boolean};
      if (meta.id && !meta.trashed) {
        return meta.id;
      }
    }
  }

  // 2. Search for an existing app-created folder with the exact workspace name
  const q = encodeURIComponent(
    `name='${DRIVE_WORKSPACE_FOLDER_NAME}' and ` +
      `mimeType='${DRIVE_MIME_FOLDER}' and trashed=false`
  );
  const searchRes = await fetchImpl(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=1`,
    {headers: {Authorization: `Bearer ${accessToken}`}}
  );
  if (searchRes.ok) {
    const list = (await searchRes.json()) as {files?: Array<{id?: string}>};
    const existingId = list.files?.[0]?.id;
    if (existingId) {
      await db
        .collection("users")
        .doc(userId)
        .collection("config")
        .doc("preferences")
        .set({driveWorkspaceFolderId: existingId}, {merge: true});
      return existingId;
    }
  }

  // 3. Create the dedicated folder in Drive root
  const createRes = await fetchImpl(
    "https://www.googleapis.com/drive/v3/files?fields=id",
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: DRIVE_WORKSPACE_FOLDER_NAME,
        mimeType: DRIVE_MIME_FOLDER,
      }),
    }
  );
  if (!createRes.ok) {
    throw new Error(`DRIVE_CREATE_FOLDER_HTTP_${createRes.status}`);
  }
  const created = (await createRes.json()) as {id?: string};
  if (!created.id) {
    throw new Error("DRIVE_CREATE_FOLDER_EMPTY_ID");
  }

  await db
    .collection("users")
    .doc(userId)
    .collection("config")
    .doc("preferences")
    .set({driveWorkspaceFolderId: created.id}, {merge: true});

  logAction("drive.folder_provisioned", {userId});
  return created.id;
}

/**
 * Lists all authorized Drive files for a user (newest first).
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @return {Promise<UserDriveFileDoc[]>} Authorized file metadata records.
 */
export async function listAuthorizedDriveFiles(
  db: Firestore,
  userId: string
): Promise<UserDriveFileDoc[]> {
  const snap = await db
    .collection("users")
    .doc(userId)
    .collection("drive_files")
    .orderBy("addedAt", "desc")
    .limit(MAX_AUTHORIZED_DRIVE_FILES)
    .get();
  return snap.docs.map((d) => d.data() as UserDriveFileDoc);
}

/**
 * Extracts plain text from a Google Docs API v1 document body.
 * @param {unknown} docJson Google Docs API response JSON.
 * @return {string} Extracted text.
 */
function extractGoogleDocText(docJson: unknown): string {
  const doc = docJson as {
    body?: {
      content?: Array<{
        paragraph?: {
          elements?: Array<{textRun?: {content?: string}}>;
        };
        table?: {
          tableRows?: Array<{
            tableCells?: Array<{
              content?: Array<{
                paragraph?: {
                  elements?: Array<{textRun?: {content?: string}}>;
                };
              }>;
            }>;
          }>;
        };
      }>;
    };
  };

  const parts: string[] = [];
  for (const el of doc.body?.content ?? []) {
    if (el.paragraph?.elements) {
      const line = el.paragraph.elements
        .map((e) => e.textRun?.content ?? "")
        .join("");
      if (line.trim()) parts.push(line.trimEnd());
    }
    if (el.table?.tableRows) {
      for (const row of el.table.tableRows) {
        const cells = (row.tableCells ?? []).map((cell) =>
          (cell.content ?? [])
            .map((c) =>
              (c.paragraph?.elements ?? [])
                .map((e) => e.textRun?.content ?? "")
                .join("")
                .trim()
            )
            .filter(Boolean)
            .join(" ")
        );
        if (cells.some(Boolean)) {
          parts.push(cells.join(" | "));
        }
      }
    }
  }
  return parts.join("\n").slice(0, MAX_DRIVE_CONTENT_CHARS);
}

/**
 * Extracts slide-by-slide plain text from a Google Slides API v1 presentation.
 * @param {unknown} presJson Google Slides API response JSON.
 * @return {string} Extracted slide text.
 */
function extractGoogleSlidesText(presJson: unknown): string {
  const pres = presJson as {
    slides?: Array<{
      pageElements?: Array<{
        shape?: {
          text?: {
            textElements?: Array<{textRun?: {content?: string}}>;
          };
        };
      }>;
    }>;
  };

  const out: string[] = [];
  (pres.slides ?? []).forEach((slide, idx) => {
    const texts: string[] = [];
    for (const el of slide.pageElements ?? []) {
      const t = (el.shape?.text?.textElements ?? [])
        .map((te) => te.textRun?.content ?? "")
        .join("")
        .trim();
      if (t) texts.push(t);
    }
    out.push(`Slide ${idx + 1}:\n${texts.join("\n")}`);
  });
  return out.join("\n\n").slice(0, MAX_DRIVE_CONTENT_CHARS);
}

/**
 * Reads content of an authorized Google Sheet, Doc, or Slides file.
 * Strictly verifies the fileId is registered under users/{userId}/drive_files.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} fileId Drive fileId.
 * @param {string} accessToken Short-lived OAuth access token.
 * @param {Function} fetchImpl Fetch implementation.
 * @return {Promise<object>} Extracted file metadata and content.
 */
export async function readAuthorizedDriveFile(
  db: Firestore,
  userId: string,
  fileId: string,
  accessToken: string,
  fetchImpl: typeof fetch = fetch
): Promise<{
  name: string;
  fileType: DriveFileType;
  webViewLink: string;
  content: string;
}> {
  const docSnap = await db
    .collection("users")
    .doc(userId)
    .collection("drive_files")
    .doc(fileId)
    .get();
  if (!docSnap.exists) {
    throw new Error("DRIVE_FILE_NOT_AUTHORIZED");
  }
  const meta = docSnap.data() as UserDriveFileDoc;
  const authHeader = {Authorization: `Bearer ${accessToken}`};
  const encId = encodeURIComponent(fileId);

  if (meta.fileType === "sheet") {
    const metaRes = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}` +
        "?fields=properties.title,sheets.properties.title",
      {headers: authHeader}
    );
    if (!metaRes.ok) {
      throw new Error(`SHEETS_HTTP_${metaRes.status}`);
    }
    const sheetMeta = (await metaRes.json()) as {
      properties?: {title?: string};
      sheets?: Array<{properties?: {title?: string}}>;
    };
    const sheetTitles = (sheetMeta.sheets ?? [])
      .map((s) => s.properties?.title || "")
      .filter(Boolean)
      .slice(0, 5);

    const sections: string[] = [];
    for (const title of sheetTitles) {
      const escaped = title.replace(/'/g, "''");
      const range = encodeURIComponent(`'${escaped}'!A1:Z200`);
      const valRes = await fetchImpl(
        `https://sheets.googleapis.com/v4/spreadsheets/${encId}/values/` +
          `${range}`,
        {headers: authHeader}
      );
      if (!valRes.ok) continue;
      const valJson = (await valRes.json()) as {values?: string[][]};
      const rows = (valJson.values ?? [])
        .map((row) => row.join(" | "))
        .join("\n");
      sections.push(`[Sheet: ${title}]\n${rows || "(empty)"}`);
    }
    return {
      name: sheetMeta.properties?.title || meta.name,
      fileType: "sheet",
      webViewLink: meta.webViewLink,
      content: sections.join("\n\n").slice(0, MAX_DRIVE_CONTENT_CHARS),
    };
  }

  if (meta.fileType === "doc") {
    const docRes = await fetchImpl(
      `https://docs.googleapis.com/v1/documents/${encId}`,
      {headers: authHeader}
    );
    if (!docRes.ok) {
      throw new Error(`DOCS_HTTP_${docRes.status}`);
    }
    const docJson = (await docRes.json()) as {title?: string};
    return {
      name: docJson.title || meta.name,
      fileType: "doc",
      webViewLink: meta.webViewLink,
      content: extractGoogleDocText(docJson),
    };
  }

  // slides
  const presRes = await fetchImpl(
    `https://slides.googleapis.com/v1/presentations/${encId}`,
    {headers: authHeader}
  );
  if (!presRes.ok) {
    throw new Error(`SLIDES_HTTP_${presRes.status}`);
  }
  const presJson = (await presRes.json()) as {title?: string};
  return {
    name: presJson.title || meta.name,
    fileType: "slides",
    webViewLink: meta.webViewLink,
    content: extractGoogleSlidesText(presJson),
  };
}

/**
 * Executes an approved create_drive_file action inside the user's
 * "TikTak AI Assistant" folder and registers it in users/{userId}/drive_files.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} accessToken Short-lived OAuth access token.
 * @param {Record<string, unknown>} rawPayload Validated action payload.
 * @param {Function} fetchImpl Fetch implementation.
 * @param {number} nowMs Current epoch ms.
 * @param {string} [cachedFolderId] Optional cached workspace folderId.
 * @return {Promise<object>} Created file summary.
 */
export async function executeCreateDriveFile(
  db: Firestore,
  userId: string,
  accessToken: string,
  rawPayload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now(),
  cachedFolderId?: string
): Promise<{fileId: string; name: string; webViewLink: string}> {
  const parsed = CreateDriveFilePayloadSchema.parse(rawPayload);
  const folderId = await ensureWorkspaceFolder(
    db,
    userId,
    accessToken,
    fetchImpl,
    cachedFolderId
  );
  const mimeType = fileTypeToMimeType(parsed.fileType);
  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  const createRes = await fetchImpl(
    "https://www.googleapis.com/drive/v3/files" +
      "?fields=id,name,mimeType,webViewLink,modifiedTime",
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: parsed.title,
        mimeType,
        parents: [folderId],
      }),
    }
  );
  if (!createRes.ok) {
    throw new Error(`DRIVE_CREATE_HTTP_${createRes.status}`);
  }
  const created = (await createRes.json()) as {
    id: string;
    name?: string;
    webViewLink?: string;
    modifiedTime?: string;
  };
  const fileId = created.id;
  const encId = encodeURIComponent(fileId);

  // Populate optional initial content
  if (parsed.fileType === "sheet" && parsed.initialRows?.length) {
    const appendRes = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}/values/A1:append` +
        "?valueInputOption=USER_ENTERED",
      {
        method: "POST",
        headers,
        body: JSON.stringify({values: parsed.initialRows}),
      }
    );
    if (!appendRes.ok) {
      throw new Error(`SHEETS_INIT_HTTP_${appendRes.status}`);
    }
  } else if (parsed.fileType === "doc" && parsed.initialContent) {
    const docRes = await fetchImpl(
      `https://docs.googleapis.com/v1/documents/${encId}:batchUpdate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          requests: [
            {
              insertText: {
                location: {index: 1},
                text: parsed.initialContent,
              },
            },
          ],
        }),
      }
    );
    if (!docRes.ok) {
      throw new Error(`DOCS_INIT_HTTP_${docRes.status}`);
    }
  } else if (parsed.fileType === "slides" && parsed.initialContent) {
    const slideId = `slide_${nowMs}`;
    const titleId = `title_${nowMs}`;
    const bodyId = `body_${nowMs}`;
    const slideRes = await fetchImpl(
      `https://slides.googleapis.com/v1/presentations/${encId}:batchUpdate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          requests: [
            {
              createSlide: {
                objectId: slideId,
                slideLayoutReference: {predefinedLayout: "TITLE_AND_BODY"},
                placeholderIdMappings: [
                  {
                    layoutPlaceholder: {type: "TITLE", index: 0},
                    objectId: titleId,
                  },
                  {
                    layoutPlaceholder: {type: "BODY", index: 0},
                    objectId: bodyId,
                  },
                ],
              },
            },
            {insertText: {objectId: titleId, text: parsed.title}},
            {insertText: {objectId: bodyId, text: parsed.initialContent}},
          ],
        }),
      }
    );
    if (!slideRes.ok) {
      throw new Error(`SLIDES_INIT_HTTP_${slideRes.status}`);
    }
  }

  const webViewLink =
    created.webViewLink || `https://drive.google.com/file/d/${fileId}/view`;
  const fileDoc: UserDriveFileDoc = {
    fileId,
    name: created.name || parsed.title,
    mimeType,
    fileType: parsed.fileType,
    webViewLink,
    modifiedTime: created.modifiedTime || new Date(nowMs).toISOString(),
    source: "created",
    addedAt: Timestamp.fromMillis(nowMs),
  };

  await db
    .collection("users")
    .doc(userId)
    .collection("drive_files")
    .doc(fileId)
    .set(fileDoc);

  logAction("drive.file_created", {userId, mimeType});
  return {fileId, name: fileDoc.name, webViewLink};
}

/**
 * Executes an approved update_drive_file action on an authorized file.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} accessToken Short-lived OAuth access token.
 * @param {Record<string, unknown>} rawPayload Validated action payload.
 * @param {Function} fetchImpl Fetch implementation.
 * @param {number} nowMs Current epoch ms.
 * @return {Promise<object>} Updated file summary.
 */
export async function executeUpdateDriveFile(
  db: Firestore,
  userId: string,
  accessToken: string,
  rawPayload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  nowMs: number = Date.now()
): Promise<{fileId: string; name: string; webViewLink: string}> {
  const parsed = UpdateDriveFilePayloadSchema.parse(rawPayload);
  const fileRef = db
    .collection("users")
    .doc(userId)
    .collection("drive_files")
    .doc(parsed.fileId);
  const fileSnap = await fileRef.get();
  if (!fileSnap.exists) {
    throw new Error("DRIVE_FILE_NOT_AUTHORIZED");
  }
  const meta = fileSnap.data() as UserDriveFileDoc;
  const encId = encodeURIComponent(parsed.fileId);
  const headers = {
    "Authorization": `Bearer ${accessToken}`,
    "Content-Type": "application/json",
  };

  if (parsed.operation === "append_rows") {
    if (meta.fileType !== "sheet" || !parsed.rows?.length) {
      throw new Error("INVALID_SHEET_APPEND");
    }
    const range = encodeURIComponent(parsed.range || "A1");
    const r = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}/values/${range}:append` +
        "?valueInputOption=USER_ENTERED",
      {
        method: "POST",
        headers,
        body: JSON.stringify({values: parsed.rows}),
      }
    );
    if (!r.ok) throw new Error(`SHEETS_APPEND_HTTP_${r.status}`);
  } else if (parsed.operation === "update_range") {
    if (meta.fileType !== "sheet" || !parsed.range || !parsed.rows?.length) {
      throw new Error("INVALID_SHEET_UPDATE");
    }
    const range = encodeURIComponent(parsed.range);
    const r = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}/values/${range}` +
        "?valueInputOption=USER_ENTERED",
      {
        method: "PUT",
        headers,
        body: JSON.stringify({values: parsed.rows}),
      }
    );
    if (!r.ok) throw new Error(`SHEETS_UPDATE_HTTP_${r.status}`);
  } else if (parsed.operation === "append_text") {
    if (meta.fileType !== "doc" || !parsed.text) {
      throw new Error("INVALID_DOC_APPEND");
    }
    const getRes = await fetchImpl(
      `https://docs.googleapis.com/v1/documents/${encId}?fields=body.content.endIndex`,
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (!getRes.ok) throw new Error(`DOCS_GET_HTTP_${getRes.status}`);
    const docJson = (await getRes.json()) as {
      body?: {content?: Array<{endIndex?: number}>};
    };
    const contentArr = docJson.body?.content ?? [];
    const lastEnd = contentArr[contentArr.length - 1]?.endIndex ?? 1;
    const insertIdx = Math.max(1, lastEnd - 1);

    const updRes = await fetchImpl(
      `https://docs.googleapis.com/v1/documents/${encId}:batchUpdate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          requests: [
            {
              insertText: {
                location: {index: insertIdx},
                text: `\n${parsed.text}`,
              },
            },
          ],
        }),
      }
    );
    if (!updRes.ok) throw new Error(`DOCS_UPDATE_HTTP_${updRes.status}`);
  } else {
    // add_slide
    if (meta.fileType !== "slides" || !parsed.slideTitle) {
      throw new Error("INVALID_SLIDE_ADD");
    }
    const slideId = `slide_${nowMs}`;
    const titleId = `title_${nowMs}`;
    const bodyId = `body_${nowMs}`;
    const requests: Array<Record<string, unknown>> = [
      {
        createSlide: {
          objectId: slideId,
          slideLayoutReference: {predefinedLayout: "TITLE_AND_BODY"},
          placeholderIdMappings: [
            {
              layoutPlaceholder: {type: "TITLE", index: 0},
              objectId: titleId,
            },
            {
              layoutPlaceholder: {type: "BODY", index: 0},
              objectId: bodyId,
            },
          ],
        },
      },
      {insertText: {objectId: titleId, text: parsed.slideTitle}},
    ];
    if (parsed.text) {
      requests.push({insertText: {objectId: bodyId, text: parsed.text}});
    }
    const updRes = await fetchImpl(
      `https://slides.googleapis.com/v1/presentations/${encId}:batchUpdate`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({requests}),
      }
    );
    if (!updRes.ok) throw new Error(`SLIDES_UPDATE_HTTP_${updRes.status}`);
  }

  await fileRef.set(
    {modifiedTime: new Date(nowMs).toISOString()},
    {merge: true}
  );
  logAction("drive.file_updated", {
    userId,
    mimeType: meta.mimeType,
    operation: parsed.operation,
  });
  return {
    fileId: meta.fileId,
    name: meta.name,
    webViewLink: meta.webViewLink,
  };
}

/**
 * GET /assistant/api/drive/files
 * Returns authorized Drive files and Drive connection/capability state.
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleListDriveFiles(
  req: Request,
  res: Response,
  deps: DriveApiDeps
): Promise<void> {
  if (req.method !== "GET") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const userRef = deps.db.collection("users").doc(session.userId);
  const [prefSnap, secretSnap, files] = await Promise.all([
    userRef.collection("config").doc("preferences").get(),
    userRef.collection("secrets").doc("google_oauth").get(),
    listAuthorizedDriveFiles(deps.db, session.userId),
  ]);

  const prefs = (prefSnap.data() as Partial<UserPreferences> | undefined) ?? {};
  const secret = secretSnap.exists ?
    (secretSnap.data() as GoogleOAuthSecret) :
    null;
  const driveConnected = Boolean(
    secret &&
      !secret.needsReconnect &&
      secret.scopes.includes(DRIVE_FILE_SCOPE as never)
  );
  const driveLevel =
    prefs.driveLevel ?? (prefs.driveEnabled ? "read" : "off");

  res.status(200).json({
    driveConnected,
    driveLevel,
    folderId: prefs.driveWorkspaceFolderId || null,
    files: files.map((f) => ({
      fileId: f.fileId,
      name: f.name,
      mimeType: f.mimeType,
      fileType: f.fileType,
      webViewLink: f.webViewLink,
      modifiedTime: f.modifiedTime,
      source: f.source,
    })),
  });
}

/**
 * POST /assistant/api/drive/picker-token
 * Mints a short-lived Google OAuth access_token for Google Picker.
 * Strictly returns Cache-Control: no-store and never exposes refresh_token.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleGetDrivePickerToken(
  req: Request,
  res: Response,
  deps: DriveApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden Origin"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const apiKey = deps.pickerApiKey ?? process.env.GOOGLE_PICKER_API_KEY ?? "";
  const appId = deps.cloudAppId ?? process.env.GOOGLE_CLOUD_APP_ID ?? "";
  if (!apiKey || !appId) {
    res.status(503).json({error: "Google Picker is not configured"});
    return;
  }

  try {
    const {accessToken, prefs} = await resolveDriveAccessToken(
      deps,
      session.userId
    );
    const folderId = await ensureWorkspaceFolder(
      deps.db,
      session.userId,
      accessToken,
      deps.fetchFn ?? fetch,
      prefs.driveWorkspaceFolderId
    );

    res.setHeader("Cache-Control", "no-store");
    logAction("drive.picker_token_issued", {userId: session.userId});
    res.status(200).json({
      accessToken,
      apiKey,
      appId,
      folderId,
    });
  } catch (err) {
    const code = err instanceof Error ? err.message : "UNKNOWN";
    logAction(
      "drive.picker_token_failed",
      {userId: session.userId, reason: code, ...sanitizeError(err)},
      "warn"
    );
    if (code === "DRIVE_SCOPE_MISSING" || code === "NEEDS_RECONNECT") {
      res.status(403).json({error: code});
      return;
    }
    res.status(502).json({error: "Failed to initialize Google Picker"});
  }
}

/**
 * POST /assistant/api/drive/files/attach
 * Verifies per-file drive.file authorization, adds the file into the user's
 * "TikTak AI Assistant" folder (preserving existing parents), and saves
 * metadata to users/{userId}/drive_files/{fileId}.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleAttachDriveFiles(
  req: Request,
  res: Response,
  deps: DriveApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden Origin"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const parsed = AttachDriveFilesRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Invalid fileIds payload"});
    return;
  }

  try {
    const {accessToken, prefs} = await resolveDriveAccessToken(
      deps,
      session.userId
    );
    const fetchImpl = deps.fetchFn ?? fetch;
    const folderId = await ensureWorkspaceFolder(
      deps.db,
      session.userId,
      accessToken,
      fetchImpl,
      prefs.driveWorkspaceFolderId
    );

    const existingFiles = await listAuthorizedDriveFiles(
      deps.db,
      session.userId
    );
    const existingIds = new Set(existingFiles.map((f) => f.fileId));
    const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
    const allowlist = new Set<string>(ALLOWED_DRIVE_MIMES);
    const attached: Array<{
      fileId: string;
      name: string;
      fileType: DriveFileType;
      webViewLink: string;
      modifiedTime: string;
    }> = [];
    const skipped: string[] = [];

    for (const fileId of parsed.data.fileIds) {
      if (
        !existingIds.has(fileId) &&
        existingIds.size + attached.length >= MAX_AUTHORIZED_DRIVE_FILES
      ) {
        skipped.push(fileId);
        continue;
      }

      const encId = encodeURIComponent(fileId);
      const metaRes = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encId}` +
          "?fields=id,name,mimeType,webViewLink,modifiedTime,parents,trashed",
        {headers: {Authorization: `Bearer ${accessToken}`}}
      );
      if (!metaRes.ok) {
        skipped.push(fileId);
        continue;
      }
      const meta = (await metaRes.json()) as {
        id?: string;
        name?: string;
        mimeType?: string;
        webViewLink?: string;
        modifiedTime?: string;
        parents?: string[];
        trashed?: boolean;
      };
      if (
        !meta.id ||
        meta.trashed ||
        !meta.mimeType ||
        !allowlist.has(meta.mimeType)
      ) {
        skipped.push(fileId);
        continue;
      }
      const fileType = mimeTypeToFileType(meta.mimeType);
      if (!fileType) {
        skipped.push(fileId);
        continue;
      }

      // Link file into "TikTak AI Assistant" folder preserving existing parents
      const parents = meta.parents ?? [];
      if (!parents.includes(folderId)) {
        const patchRes = await fetchImpl(
          `https://www.googleapis.com/drive/v3/files/${encId}` +
            `?addParents=${encodeURIComponent(folderId)}&fields=id`,
          {
            method: "PATCH",
            headers: {
              "Authorization": `Bearer ${accessToken}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({}),
          }
        );
        if (!patchRes.ok) {
          logAction(
            "drive.add_parent_failed",
            {userId: session.userId, statusCode: patchRes.status},
            "warn"
          );
        }
      }

      const webViewLink =
        meta.webViewLink || `https://drive.google.com/file/d/${meta.id}/view`;
      const modifiedTime = meta.modifiedTime || new Date(nowMs).toISOString();
      const docData: UserDriveFileDoc = {
        fileId: meta.id,
        name: (meta.name || "Untitled").slice(0, 150),
        mimeType: meta.mimeType as AllowedDriveMime,
        fileType,
        webViewLink,
        modifiedTime,
        source: "picked",
        addedAt: Timestamp.fromMillis(nowMs),
      };

      await deps.db
        .collection("users")
        .doc(session.userId)
        .collection("drive_files")
        .doc(meta.id)
        .set(docData);

      existingIds.add(meta.id);
      attached.push({
        fileId: docData.fileId,
        name: docData.name,
        fileType: docData.fileType,
        webViewLink: docData.webViewLink,
        modifiedTime: docData.modifiedTime,
      });
    }

    logAction("drive.files_attached", {
      userId: session.userId,
      attachedCount: attached.length,
      skippedCount: skipped.length,
    });
    res.status(200).json({attached, skipped});
  } catch (err) {
    const code = err instanceof Error ? err.message : "UNKNOWN";
    logAction(
      "drive.attach_failed",
      {userId: session.userId, reason: code, ...sanitizeError(err)},
      "warn"
    );
    if (code === "DRIVE_SCOPE_MISSING" || code === "NEEDS_RECONNECT") {
      res.status(403).json({error: code});
      return;
    }
    res.status(502).json({error: "Failed to attach Drive files"});
  }
}

/**
 * DELETE /assistant/api/drive/files/:fileId
 * Detaches a file from "TikTak AI Assistant" (without deleting the user's
 * original file from Drive) and removes it from users/{userId}/drive_files.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @param {string} fileId Target Drive fileId.
 * @return {Promise<void>}
 */
export async function handleRemoveDriveFile(
  req: Request,
  res: Response,
  deps: DriveApiDeps,
  fileId: string
): Promise<void> {
  if (req.method !== "DELETE") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden Origin"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const parsedId = DriveFileIdSchema.safeParse(fileId);
  if (!parsedId.success) {
    res.status(400).json({error: "Invalid fileId"});
    return;
  }

  const fileRef = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("drive_files")
    .doc(parsedId.data);
  const snap = await fileRef.get();
  if (!snap.exists) {
    res.status(404).json({error: "File not found"});
    return;
  }

  // Best-effort detach from workspace folder (never delete the original file)
  try {
    const {accessToken, prefs} = await resolveDriveAccessToken(
      deps,
      session.userId
    );
    const folderId = prefs.driveWorkspaceFolderId;
    if (folderId) {
      const fetchImpl = deps.fetchFn ?? fetch;
      const encId = encodeURIComponent(parsedId.data);
      const metaRes = await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encId}?fields=parents`,
        {headers: {Authorization: `Bearer ${accessToken}`}}
      );
      if (metaRes.ok) {
        const meta = (await metaRes.json()) as {parents?: string[]};
        const parents = meta.parents ?? [];
        if (parents.includes(folderId)) {
          const addRoot = parents.length <= 1 ? "&addParents=root" : "";
          const rem = encodeURIComponent(folderId);
          await fetchImpl(
            `https://www.googleapis.com/drive/v3/files/${encId}` +
              `?removeParents=${rem}${addRoot}&fields=id`,
            {
              method: "PATCH",
              headers: {
                "Authorization": `Bearer ${accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({}),
            }
          );
        }
      }
    }
  } catch (err) {
    logAction(
      "drive.detach_parent_warning",
      {userId: session.userId, ...sanitizeError(err)},
      "warn"
    );
  }

  await fileRef.delete();
  logAction("drive.file_removed", {userId: session.userId});
  res.status(200).json({ok: true});
}

const DEFAULT_EXPENSE_HEADERS = [
  "קבוצת הוצאות",
  "סוג ההוצאה",
  "ספק",
  "מספר חשבונית",
  "תאריך חשבונית",
  "סכום הוצאה",
  "תמונה",
  "תאור",
] as const;

/**
 * Idempotently finds or creates the yearly receipts subfolder ("קבלות YYYY")
 * inside the user's "TikTak AI Assistant" Drive workspace folder.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} accessToken Google OAuth access token.
 * @param {string} year Four-digit year (e.g. "2026").
 * @param {Function} fetchImpl Fetch implementation.
 * @param {string} [cachedWorkspaceFolderId] Cached workspace folder ID.
 * @return {Promise<object>} Folder id and name.
 */
export async function ensureExpensesYearFolder(
  db: Firestore,
  userId: string,
  accessToken: string,
  year: string,
  fetchImpl: typeof fetch = fetch,
  cachedWorkspaceFolderId?: string
): Promise<{folderId: string; folderName: string}> {
  const parentId = await ensureWorkspaceFolder(
    db,
    userId,
    accessToken,
    fetchImpl,
    cachedWorkspaceFolderId
  );
  const folderName = `קבלות ${year}`;
  const q = encodeURIComponent(
    `name='${folderName}' and '${parentId}' in parents and ` +
      `mimeType='${DRIVE_MIME_FOLDER}' and trashed=false`
  );
  const searchRes = await fetchImpl(
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
    {headers: {Authorization: `Bearer ${accessToken}`}}
  );
  if (searchRes.ok) {
    const list = (await searchRes.json()) as {
      files?: Array<{id?: string; name?: string}>;
    };
    const existing = list.files?.[0];
    if (existing?.id) {
      return {folderId: existing.id, folderName: existing.name || folderName};
    }
  }

  const createRes = await fetchImpl(
    "https://www.googleapis.com/drive/v3/files?fields=id,name",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        name: folderName,
        mimeType: DRIVE_MIME_FOLDER,
        parents: [parentId],
      }),
    }
  );
  if (!createRes.ok) {
    throw new Error(`DRIVE_CREATE_RECEIPTS_FOLDER_HTTP_${createRes.status}`);
  }
  const created = (await createRes.json()) as {id?: string; name?: string};
  if (!created.id) {
    throw new Error("DRIVE_CREATE_RECEIPTS_FOLDER_EMPTY_ID");
  }
  return {folderId: created.id, folderName: created.name || folderName};
}

/**
 * Uploads a receipt image or PDF to Google Drive via multipart upload and
 * verifies that Drive returned both fileId and webViewLink.
 *
 * @param {string} accessToken Google OAuth access token.
 * @param {string} folderId Target Drive folder ID.
 * @param {string} fileName Sanitized file name.
 * @param {string} mimeType File MIME type.
 * @param {string} dataBase64 Raw base64 file bytes.
 * @param {Function} fetchImpl Fetch implementation.
 * @return {Promise<object>} Uploaded file metadata.
 */
export async function uploadReceiptToDrive(
  accessToken: string,
  folderId: string,
  fileName: string,
  mimeType: string,
  dataBase64: string,
  fetchImpl: typeof fetch = fetch
): Promise<{fileId: string; name: string; webViewLink: string}> {
  const safeName = sanitizeDriveFileName(fileName);
  const boundary = `tiktak_receipt_${Date.now().toString(36)}`;
  const metadataPart = JSON.stringify({
    name: safeName,
    mimeType,
    parents: [folderId],
  });

  const fileBytes = Buffer.from(dataBase64, "base64");
  const preamble = Buffer.from(
    `--${boundary}\r\n` +
      "Content-Type: application/json; charset=UTF-8\r\n\r\n" +
      `${metadataPart}\r\n` +
      `--${boundary}\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    "utf8"
  );
  const epilogue = Buffer.from(`\r\n--${boundary}--`, "utf8");
  const body = Buffer.concat([preamble, fileBytes, epilogue]);

  const uploadRes = await fetchImpl(
    "https://www.googleapis.com/upload/drive/v3/files" +
      "?uploadType=multipart&fields=id,name,webViewLink",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": `multipart/related; boundary=${boundary}`,
      },
      body,
    }
  );
  if (!uploadRes.ok) {
    throw new Error(`DRIVE_UPLOAD_RECEIPT_HTTP_${uploadRes.status}`);
  }
  const uploaded = (await uploadRes.json()) as {
    id?: string;
    name?: string;
    webViewLink?: string;
  };
  if (!uploaded.id || !uploaded.webViewLink) {
    throw new Error("DRIVE_UPLOAD_RECEIPT_INCOMPLETE_RESPONSE");
  }
  return {
    fileId: uploaded.id,
    name: uploaded.name || safeName,
    webViewLink: uploaded.webViewLink,
  };
}

/**
 * Inspects an Expenses Sheet to read its first tab title, Row 1 headers, and
 * recent rows for duplicate detection (date, time, supplier, invoice number).
 *
 * @param {string} accessToken Google OAuth access token.
 * @param {string} sheetId Authorized Google Sheet ID.
 * @param {string | undefined} preferredTab Optional preferred tab name.
 * @param {Function} fetchImpl Fetch implementation.
 * @return {Promise<object>} Sheet tab name, headers, and rows.
 */
export async function inspectExpensesSheet(
  accessToken: string,
  sheetId: string,
  preferredTab?: string,
  fetchImpl: typeof fetch = fetch
): Promise<{
  tabName: string;
  headers: string[];
  rows: string[][];
}> {
  const encId = encodeURIComponent(sheetId);
  let tabName = preferredTab || "";

  if (!tabName) {
    const metaRes = await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}` +
        "?fields=sheets(properties(title))",
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as {
        sheets?: Array<{properties?: {title?: string}}>;
      };
      tabName = meta.sheets?.[0]?.properties?.title || "Sheet1";
    } else {
      tabName = "Sheet1";
    }
  }

  const range = encodeURIComponent(`'${tabName.replace(/'/g, "''")}'!A1:J200`);
  const valsRes = await fetchImpl(
    `https://sheets.googleapis.com/v4/spreadsheets/${encId}/values/${range}`,
    {headers: {Authorization: `Bearer ${accessToken}`}}
  );
  if (!valsRes.ok) {
    return {tabName, headers: [...DEFAULT_EXPENSE_HEADERS], rows: []};
  }
  const vals = (await valsRes.json()) as {values?: string[][]};
  const allRows = vals.values ?? [];
  const headers =
    allRows.length > 0 && allRows[0].length > 0 ?
      allRows[0].map((h) => String(h).trim()) :
      [...DEFAULT_EXPENSE_HEADERS];
  return {
    tabName,
    headers,
    rows: allRows.slice(1),
  };
}

/**
 * Checks recent sheet rows for a potential duplicate receipt based on
 * date, time (when present), supplier, or invoice number.
 *
 * @param {string[]} headers Sheet header row.
 * @param {Array<Array<string>>} rows Existing data rows.
 * @param {object} candidate Candidate receipt fields.
 * @return {?string} Hebrew duplicate warning or null.
 */
export function findDuplicateExpenseWarning(
  headers: string[],
  rows: string[][],
  candidate: {
    vendor: string;
    invoiceDate: string;
    invoiceTime?: string;
    invoiceNumber?: string;
    amount: number;
  }
): string | null {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  const normVendor = norm(candidate.vendor);
  const normDate = norm(candidate.invoiceDate);
  const normTime = candidate.invoiceTime ? norm(candidate.invoiceTime) : "";
  const normInv = candidate.invoiceNumber ? norm(candidate.invoiceNumber) : "";

  const idxOf = (label: string, fallback: number) => {
    const found = headers.findIndex((h) => h.includes(label));
    return found >= 0 ? found : fallback;
  };
  const vendorIdx = idxOf("ספק", 2);
  const invIdx = idxOf("מספר חשבונית", 3);
  const dateIdx = idxOf("תאריך", 4);
  const amountIdx = idxOf("סכום", 5);
  const descIdx = idxOf("תאור", 7);

  for (const row of rows) {
    const rowVendor = norm(String(row[vendorIdx] ?? ""));
    const rowInv = norm(String(row[invIdx] ?? ""));
    const rowDate = norm(String(row[dateIdx] ?? ""));
    const rowDesc = norm(String(row[descIdx] ?? ""));
    const rowAmountNum = Number(
      String(row[amountIdx] ?? "").replace(/[^\d.-]/g, "")
    );

    if (normInv && rowInv && normInv === rowInv && rowVendor === normVendor) {
      return `חשבונית ${candidate.invoiceNumber} של ` +
        `${candidate.vendor} כבר קיימת בגיליון.`;
    }
    const sameVendorDate =
      normVendor &&
      rowVendor === normVendor &&
      normDate &&
      rowDate === normDate;
    if (sameVendorDate) {
      if (normTime && rowDesc.includes(normTime)) {
        return `נמצאה הוצאה זהה מתאריך ${candidate.invoiceDate} ` +
          `בשעה ${candidate.invoiceTime} אצל ${candidate.vendor}.`;
      }
      if (
        !Number.isNaN(rowAmountNum) &&
        Math.abs(rowAmountNum - candidate.amount) < 0.01
      ) {
        return `נמצאה הוצאה דומה (${candidate.amount}) ` +
          `מתאריך ${candidate.invoiceDate} אצל ${candidate.vendor}.`;
      }
    }
  }
  return null;
}

/**
 * Executes a confirmed `add_expense_receipt` pending action:
 * 1. Loads staged attachment from ephemeral_attachments/{attachmentId}.
 * 2. Uploads receipt to Drive (verified id + webViewLink).
 * 3. Appends the sanitized row to the Expenses Sheet.
 * 4. Deletes ephemeral_attachments/{attachmentId} ONLY after verified upload.
 *
 * @param {Firestore} db Firestore instance.
 * @param {string} userId Verified owner userId.
 * @param {string} accessToken Google OAuth access token.
 * @param {Record<string, unknown>} rawPayload Validated action payload.
 * @param {Function} fetchImpl Fetch implementation.
 * @param {number} nowMs Current epoch ms.
 * @param {string} [cachedWorkspaceFolderId] Cached workspace folder ID.
 * @return {Promise<object>} Result with sheet and receipt links.
 */
export async function executeAddExpenseReceipt(
  db: Firestore,
  userId: string,
  accessToken: string,
  rawPayload: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
  nowMs = Date.now(),
  cachedWorkspaceFolderId?: string
): Promise<{
  sheetName: string;
  sheetUrl: string;
  receiptName: string;
  receiptUrl: string;
  folderName: string;
}> {
  const payload = AddExpenseReceiptPayloadSchema.parse(rawPayload);

  // 1. Verify sheet is authorized in users/{userId}/drive_files
  const sheetSnap = await db
    .collection("users")
    .doc(userId)
    .collection("drive_files")
    .doc(payload.sheetId)
    .get();
  if (!sheetSnap.exists) {
    throw new Error("DRIVE_FILE_NOT_AUTHORIZED");
  }
  const sheetDoc = sheetSnap.data() as UserDriveFileDoc;

  // 2. Load staged attachment (including chunks if any)
  const attRef = db
    .collection("ephemeral_attachments")
    .doc(payload.attachmentId);
  const attSnap = await attRef.get();
  if (!attSnap.exists) {
    throw new Error("RECEIPT_ATTACHMENT_EXPIRED");
  }
  const attData = attSnap.data() as EphemeralAttachmentDoc;
  if (attData.userId !== userId) {
    throw new Error("RECEIPT_ATTACHMENT_FORBIDDEN");
  }

  let dataBase64 = attData.dataBase64 ?? "";
  const chunkCount = attData.chunkCount ?? 0;
  if (chunkCount > 0) {
    const chunkSnaps = await Promise.all(
      Array.from({length: chunkCount}, (_, idx) =>
        attRef.collection("chunks").doc(String(idx)).get()
      )
    );
    dataBase64 = chunkSnaps
      .map((s) => (s.data()?.data as string | undefined) ?? "")
      .join("");
  }
  if (!dataBase64) {
    throw new Error("RECEIPT_ATTACHMENT_EMPTY");
  }

  // 3. Resolve target Drive folder (Picker folder or default "קבלות YYYY")
  let folderId = payload.targetFolderId;
  let folderName = payload.targetFolderName || "";
  if (folderId) {
    const checkRes = await fetchImpl(
      "https://www.googleapis.com/drive/v3/files/" +
        `${encodeURIComponent(folderId)}?fields=id,name,mimeType,trashed`,
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (!checkRes.ok) {
      throw new Error(`DRIVE_FOLDER_ACCESS_HTTP_${checkRes.status}`);
    }
    const meta = (await checkRes.json()) as {
      id?: string;
      name?: string;
      mimeType?: string;
      trashed?: boolean;
    };
    if (!meta.id || meta.trashed || meta.mimeType !== DRIVE_MIME_FOLDER) {
      throw new Error("DRIVE_FOLDER_INVALID");
    }
    folderName = meta.name || folderName || "תיקייה נבחרת";
  } else {
    const year = extractYearFromDate(payload.invoiceDate, nowMs);
    const ensured = await ensureExpensesYearFolder(
      db,
      userId,
      accessToken,
      year,
      fetchImpl,
      cachedWorkspaceFolderId
    );
    folderId = ensured.folderId;
    folderName = ensured.folderName;
  }

  // 4. Upload receipt to Drive and verify id + webViewLink
  const uploaded = await uploadReceiptToDrive(
    accessToken,
    folderId,
    payload.receiptFileName,
    attData.mimeType,
    dataBase64,
    fetchImpl
  );

  // 5. Inspect Sheet headers & build row aligned to columns
  const inspected = await inspectExpensesSheet(
    accessToken,
    payload.sheetId,
    payload.tabName,
    fetchImpl
  );

  const safeHyperlinkUrl = uploaded.webViewLink.replace(/"/g, "");
  const safeHyperlinkLabel = sanitizeSheetCellValue(uploaded.name)
    .replace(/"/g, "");
  const imageFormula =
    `=HYPERLINK("${safeHyperlinkUrl}", "${safeHyperlinkLabel}")`;
  const descWithTime =
    payload.invoiceTime && !payload.description.includes(payload.invoiceTime) ?
      [payload.description, payload.invoiceTime].filter(Boolean).join(" · ") :
      payload.description;

  const valueForHeader = (header: string): string | number => {
    if (header.includes("קבוצת")) {
      return sanitizeSheetCellValue(payload.expenseGroup);
    }
    if (header.includes("סוג")) {
      return sanitizeSheetCellValue(payload.expenseType);
    }
    if (header.includes("ספק")) {
      return sanitizeSheetCellValue(payload.vendor);
    }
    if (header.includes("מספר חשבונית")) {
      return sanitizeSheetCellValue(payload.invoiceNumber);
    }
    if (header.includes("תאריך")) {
      return sanitizeSheetCellValue(payload.invoiceDate);
    }
    if (header.includes("סכום")) return payload.amount;
    if (header.includes("תמונה")) return imageFormula;
    if (header.includes("תאור") || header.includes("תיאור")) {
      return sanitizeSheetCellValue(descWithTime);
    }
    return "";
  };

  const rowValues = inspected.headers.map(valueForHeader);
  const encSheetId = encodeURIComponent(payload.sheetId);
  const appendRange = encodeURIComponent(
    `'${inspected.tabName.replace(/'/g, "''")}'!A1`
  );
  const appendRes = await fetchImpl(
    `https://sheets.googleapis.com/v4/spreadsheets/${encSheetId}` +
      `/values/${appendRange}:append` +
      "?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS",
    {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({values: [rowValues]}),
    }
  );
  if (!appendRes.ok) {
    throw new Error(`SHEETS_APPEND_EXPENSE_HTTP_${appendRes.status}`);
  }

  // 6. Verified Drive upload + Sheet append succeeded -> delete attachment
  const cleanupPromises: Promise<unknown>[] = [];
  for (let i = 0; i < chunkCount; i++) {
    cleanupPromises.push(
      attRef.collection("chunks").doc(String(i)).delete().catch(() => undefined)
    );
  }
  cleanupPromises.push(attRef.delete().catch(() => undefined));
  await Promise.all(cleanupPromises);

  logAction("drive.expense_receipt_saved", {
    userId,
    mimeType: attData.mimeType,
  });

  return {
    sheetName: sheetDoc.name,
    sheetUrl: sheetDoc.webViewLink,
    receiptName: uploaded.name,
    receiptUrl: uploaded.webViewLink,
    folderName,
  };
}

/**
 * POST /assistant/api/drive/expenses-folder
 * Validates a Google Picker-selected folder (under drive.file) and saves it as
 * the user's custom receipt destination folder, or clears it back to default.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleSetExpensesFolder(
  req: Request,
  res: Response,
  deps: DriveApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden Origin"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }
  const parsed = SetExpensesFolderRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({error: "Invalid folderId"});
    return;
  }

  const prefRef = deps.db
    .collection("users")
    .doc(session.userId)
    .collection("config")
    .doc("preferences");

  if (!parsed.data.folderId) {
    await prefRef.set(
      {
        expensesReceiptsFolderId: null,
        expensesReceiptsFolderName: null,
      },
      {merge: true}
    );
    logAction("drive.expenses_folder_cleared", {userId: session.userId});
    res.status(200).json({folderId: null, folderName: null});
    return;
  }

  try {
    const {accessToken} = await resolveDriveAccessToken(deps, session.userId);
    const fetchImpl = deps.fetchFn ?? fetch;
    const encId = encodeURIComponent(parsed.data.folderId);
    const metaRes = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files/${encId}?fields=id,name,mimeType,trashed`,
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    if (!metaRes.ok) {
      res.status(403).json({error: "DRIVE_FOLDER_NOT_AUTHORIZED"});
      return;
    }
    const meta = (await metaRes.json()) as {
      id?: string;
      name?: string;
      mimeType?: string;
      trashed?: boolean;
    };
    if (!meta.id || meta.trashed || meta.mimeType !== DRIVE_MIME_FOLDER) {
      res.status(400).json({error: "INVALID_DRIVE_FOLDER"});
      return;
    }
    const folderName = meta.name || "תיקייה נבחרת";
    await prefRef.set(
      {
        expensesReceiptsFolderId: meta.id,
        expensesReceiptsFolderName: folderName,
      },
      {merge: true}
    );
    logAction("drive.expenses_folder_set", {userId: session.userId});
    res.status(200).json({folderId: meta.id, folderName});
  } catch (err) {
    const msg = err instanceof Error ? err.message : "DRIVE_FOLDER_ERROR";
    if (msg === "NEEDS_RECONNECT" || msg === "DRIVE_SCOPE_MISSING") {
      res.status(403).json({error: msg});
      return;
    }
    logAction("drive.expenses_folder_error", {
      userId: session.userId,
      ...sanitizeError(err),
    }, "warn");
    res.status(500).json({error: "Failed to set expenses folder"});
  }
}

/**
 * POST /assistant/api/drive/expenses-sheet/create
 * Creates a new RTL Google Sheet inside "TikTak AI Assistant" pre-populated
 * with the 8 Hebrew expense headers, registers it in drive_files, and sets it
 * as the user's active expensesSheetId.
 *
 * @param {Request} req HTTP request.
 * @param {Response} res HTTP response.
 * @param {DriveApiDeps} deps Dependencies.
 * @return {Promise<void>}
 */
export async function handleCreateExpensesSheet(
  req: Request,
  res: Response,
  deps: DriveApiDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }
  if (!verifyAllowedOrigin(req, getAllowedOrigins(deps))) {
    res.status(403).json({error: "Forbidden Origin"});
    return;
  }
  const session = await resolveSession(req, deps);
  if (!session) {
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  try {
    const {accessToken, prefs} = await resolveDriveAccessToken(
      deps,
      session.userId
    );
    const fetchImpl = deps.fetchFn ?? fetch;
    const nowMs = deps.nowMs ? deps.nowMs() : Date.now();
    const year = String(new Date(nowMs).getUTCFullYear());
    const sheetTitle = `הוצאות ${year}`;

    const folderId = await ensureWorkspaceFolder(
      deps.db,
      session.userId,
      accessToken,
      fetchImpl,
      prefs.driveWorkspaceFolderId
    );

    const createRes = await fetchImpl(
      "https://sheets.googleapis.com/v4/spreadsheets",
      {
        method: "POST",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          properties: {title: sheetTitle, locale: "iw_IL"},
          sheets: [
            {
              properties: {
                title: "הוצאות",
                rightToLeft: true,
              },
            },
          ],
        }),
      }
    );
    if (!createRes.ok) {
      throw new Error(`SHEETS_CREATE_HTTP_${createRes.status}`);
    }
    const created = (await createRes.json()) as {
      spreadsheetId?: string;
      spreadsheetUrl?: string;
    };
    const fileId = created.spreadsheetId;
    if (!fileId) {
      throw new Error("SHEETS_CREATE_EMPTY_ID");
    }

    // Move into TikTak AI Assistant folder
    const encId = encodeURIComponent(fileId);
    const metaRes = await fetchImpl(
      `https://www.googleapis.com/drive/v3/files/${encId}` +
        "?fields=parents,webViewLink,modifiedTime",
      {headers: {Authorization: `Bearer ${accessToken}`}}
    );
    let webViewLink =
      created.spreadsheetUrl ||
      `https://docs.google.com/spreadsheets/d/${fileId}/edit`;
    let modifiedTime = new Date(nowMs).toISOString();
    if (metaRes.ok) {
      const meta = (await metaRes.json()) as {
        parents?: string[];
        webViewLink?: string;
        modifiedTime?: string;
      };
      if (meta.webViewLink) webViewLink = meta.webViewLink;
      if (meta.modifiedTime) modifiedTime = meta.modifiedTime;
      const oldParents = (meta.parents ?? [])
        .filter((p) => p !== folderId)
        .join(",");
      const remParam = oldParents ?
        `&removeParents=${encodeURIComponent(oldParents)}` :
        "";
      await fetchImpl(
        `https://www.googleapis.com/drive/v3/files/${encId}` +
          `?addParents=${encodeURIComponent(folderId)}${remParam}&fields=id`,
        {
          method: "PATCH",
          headers: {
            "Authorization": `Bearer ${accessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({}),
        }
      );
    }

    // Populate Row 1 Hebrew headers
    const headerRange = encodeURIComponent("'הוצאות'!A1:H1");
    await fetchImpl(
      `https://sheets.googleapis.com/v4/spreadsheets/${encId}` +
        `/values/${headerRange}?valueInputOption=USER_ENTERED`,
      {
        method: "PUT",
        headers: {
          "Authorization": `Bearer ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({values: [[...DEFAULT_EXPENSE_HEADERS]]}),
      }
    );

    const userRef = deps.db.collection("users").doc(session.userId);
    const driveDoc: UserDriveFileDoc = {
      fileId,
      name: sheetTitle,
      mimeType: DRIVE_MIME_SHEET,
      fileType: "sheet",
      webViewLink,
      modifiedTime,
      source: "created",
      addedAt: Timestamp.fromMillis(nowMs),
    };
    await Promise.all([
      userRef.collection("drive_files").doc(fileId).set(driveDoc),
      userRef
        .collection("config")
        .doc("preferences")
        .set(
          {
            expensesSheetId: fileId,
            expensesSheetName: sheetTitle,
            expensesSheetTabName: "הוצאות",
          },
          {merge: true}
        ),
    ]);

    logAction("drive.file_created", {
      userId: session.userId,
      mimeType: DRIVE_MIME_SHEET,
    });
    res.status(200).json({fileId, name: sheetTitle, webViewLink});
  } catch (err) {
    const msg = err instanceof Error ? err.message : "SHEETS_CREATE_ERROR";
    if (msg === "NEEDS_RECONNECT" || msg === "DRIVE_SCOPE_MISSING") {
      res.status(403).json({error: msg});
      return;
    }
    logAction("drive.expenses_folder_error", {
      userId: session.userId,
      ...sanitizeError(err),
    }, "warn");
    res.status(500).json({error: "Failed to create expenses sheet"});
  }
}
