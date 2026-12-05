import * as crypto from "crypto";
import {
  FieldValue,
  Firestore,
  getFirestore,
  Timestamp,
} from "firebase-admin/firestore";
import {getApps, initializeApp} from "firebase-admin/app";
import * as logger from "firebase-functions/logger";
import {defineSecret} from "firebase-functions/params";
import {onRequest, Request} from "firebase-functions/v2/https";
import {Response} from "express";
import {
  SessionMessage,
  WhatsAppProxyPayloadSchema,
} from "../types/schema.js";
import {logAction} from "../utils/auditLog.js";

const MAX_TIMESTAMP_DRIFT_SECONDS = 60;
const MAX_SESSION_MESSAGES = 100;

export const internalProxySecret = defineSecret("INTERNAL_PROXY_SECRET");

export interface ProxyHandlerDeps {
  db: Firestore;
  getSecret: () => string;
  nowSeconds?: () => number;
}

/**
 * Ensures Firebase Admin is initialized once and returns Firestore instance.
 * @return {Firestore} Initialized Firestore client.
 */
function getDefaultFirestore(): Firestore {
  if (getApps().length === 0) {
    initializeApp();
  }
  return getFirestore();
}

/**
 * Verifies X-Timestamp freshness (within +/- 60s) and HMAC-SHA256 signature
 * over `${timestamp}.${rawBody}` using constant-time comparison.
 *
 * @param {string | undefined} signatureHeader Value of X-Internal-Proxy-Sig.
 * @param {string | undefined} timestampHeader Value of X-Timestamp (Unix sec).
 * @param {string} rawBody Raw UTF-8 request body.
 * @param {string} secret Shared HMAC secret.
 * @param {number} nowSeconds Current Unix timestamp in seconds.
 * @return {boolean} True if signature and timestamp are valid.
 */
export function verifyInternalProxySignature(
  signatureHeader: string | undefined,
  timestampHeader: string | undefined,
  rawBody: string,
  secret: string,
  nowSeconds: number
): boolean {
  if (!signatureHeader || !timestampHeader || !secret) {
    return false;
  }

  const parsedTimestamp = Number(timestampHeader);
  if (!Number.isInteger(parsedTimestamp) || parsedTimestamp <= 0) {
    return false;
  }

  if (Math.abs(nowSeconds - parsedTimestamp) > MAX_TIMESTAMP_DRIFT_SECONDS) {
    return false;
  }

  const normalizedSig = signatureHeader.startsWith("sha256=") ?
    signatureHeader.slice("sha256=".length) :
    signatureHeader;

  if (!/^[0-9a-fA-F]{64}$/.test(normalizedSig)) {
    return false;
  }

  const expectedHex = crypto
    .createHmac("sha256", secret)
    .update(`${timestampHeader}.${rawBody}`)
    .digest("hex");

  const actualBuf = Buffer.from(normalizedSig, "hex");
  const expectedBuf = Buffer.from(expectedHex, "hex");

  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Core HTTP handler for /proxy/whatsapp, decoupled for unit & emulator testing.
 *
 * @param {Request} req Incoming HTTP request.
 * @param {Response} res Express HTTP response.
 * @param {ProxyHandlerDeps} deps Injected Firestore & secret dependencies.
 * @return {Promise<void>}
 */
export async function handleWhatsappProxy(
  req: Request,
  res: Response,
  deps: ProxyHandlerDeps
): Promise<void> {
  if (req.method !== "POST") {
    res.status(405).json({error: "Method Not Allowed"});
    return;
  }

  const secret = deps.getSecret();
  if (!secret) {
    logger.error("Proxy secret is not configured");
    res.status(500).json({error: "Internal Server Error"});
    return;
  }

  const signatureHeader = req.get("X-Internal-Proxy-Sig");
  const timestampHeader = req.get("X-Timestamp");
  const rawBody = req.rawBody ?
    req.rawBody.toString("utf8") :
    JSON.stringify(req.body ?? {});
  const nowSeconds = deps.nowSeconds ?
    deps.nowSeconds() :
    Math.floor(Date.now() / 1000);

  const isValidSig = verifyInternalProxySignature(
    signatureHeader,
    timestampHeader,
    rawBody,
    secret,
    nowSeconds
  );

  if (!isValidSig) {
    logAction("whatsapp.message.rejected", {
      statusCode: 401,
      reason: "invalid_signature_or_timestamp",
    }, "warn");
    res.status(401).json({error: "Unauthorized"});
    return;
  }

  const parsed = WhatsAppProxyPayloadSchema.safeParse(req.body);
  if (!parsed.success) {
    logAction("whatsapp.message.rejected", {
      statusCode: 400,
      reason: "invalid_payload_schema",
    }, "warn");
    res.status(400).json({error: "Bad Request"});
    return;
  }

  const payload = parsed.data;

  // Resolve userId strictly from the verified E.164 phone number in Firestore.
  const usersSnap = await deps.db
    .collection("users")
    .where("phoneE164", "==", payload.from)
    .limit(1)
    .get();

  if (usersSnap.empty) {
    // Generic response without leaking registration status or logging PII.
    logAction("whatsapp.message.ignored", {
      messageId: payload.messageId,
      reason: "unregistered_sender",
    });
    res.status(200).json({status: "ignored"});
    return;
  }

  const userId = usersSnap.docs[0].id;
  const sessionRef = deps.db
    .collection("users")
    .doc(userId)
    .collection("sessions")
    .doc("active");

  const newMessage: SessionMessage = {
    role: "user",
    content: payload.text,
    timestamp: Timestamp.fromMillis(payload.timestamp * 1000),
  };

  await deps.db.runTransaction(async (tx) => {
    const sessionSnap = await tx.get(sessionRef);
    const existing = sessionSnap.exists ?
      (sessionSnap.data()?.messages as SessionMessage[] | undefined) ?? [] :
      [];
    const updatedMessages = [...existing, newMessage].slice(
      -MAX_SESSION_MESSAGES
    );
    tx.set(
      sessionRef,
      {
        messages: updatedMessages,
        lastActiveAt: FieldValue.serverTimestamp(),
      },
      {merge: true}
    );
  });

  logAction("whatsapp.message.accepted", {
    userId,
    messageId: payload.messageId,
    routingMode: payload.routingMode ?? "family_only",
  });

  res.status(200).json({status: "accepted", userId});
}

/**
 * Cloud Function endpoint: /proxy/whatsapp
 */
export const whatsappProxy = onRequest(
  {
    region: "me-west1",
    maxInstances: 10,
    secrets: [internalProxySecret],
  },
  async (req, res) => {
    await handleWhatsappProxy(req, res, {
      db: getDefaultFirestore(),
      getSecret: () => internalProxySecret.value(),
    });
  }
);
