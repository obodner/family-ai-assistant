import {Firestore, Timestamp} from "firebase-admin/firestore";
import {Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {OAuth2Client} from "google-auth-library";
import {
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
  GoogleOAuthSecret,
  UpdateDriveFilePayloadSchema,
  UserDriveFileDoc,
  UserPreferences,
} from "../types/schema.js";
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
async function resolveDriveAccessToken(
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
