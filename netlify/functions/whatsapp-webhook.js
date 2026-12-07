// netlify/functions/whatsapp-webhook.js
// WhatsApp reply receiver for DR.CPS Clinic.
//
// Receives incoming WhatsApp messages (patient replies to the clinic's
// appointment reminders) through Meta's WhatsApp Cloud API webhook,
// matches the sender to a patient in Firestore, and stores the reply in
// the 'whatsapp_replies' collection so the clinic owner can be notified.
//
// Runs on Netlify Functions (Node). No extra dependencies — only Node
// built-ins (crypto) and the global fetch. The repo is ESM
// ("type": "module" in package.json), so this file uses import/export.
//
// Environment variables (set in Netlify > Site settings > Environment
// variables — never in this file):
//   WHATSAPP_VERIFY_TOKEN         - any string you invent; must match the
//                                   Verify token entered in Meta's webhook setup
//   WHATSAPP_APP_SECRET           - the "CPS Reminders" Meta app secret
//                                   (App Settings > Basic > App Secret)
//   FIREBASE_SERVICE_ACCOUNT_JSON - the whole service-account JSON for
//                                   Firebase project cps-clinic-register,
//                                   as one string. The service account needs
//                                   the Cloud Datastore User role.
//
// The function never logs or stores any of these values.

import crypto from "node:crypto";

const PROJECT_ID = "cps-clinic-register";
const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents`;
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const DATASTORE_SCOPE = "https://www.googleapis.com/auth/datastore";

function env(name) {
  const v = process.env[name];
  return v && v.trim() !== "" ? v : null;
}

function verifySignature(appSecret, rawBody, signatureHeader) {
  if (!signatureHeader || !signatureHeader.startsWith("sha256=")) return false;
  const expected = signatureHeader.slice("sha256=".length);
  const digest = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const a = Buffer.from(digest, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

let cachedToken = null;

function getServiceAccount() {
  const raw = env("FIREBASE_SERVICE_ACCOUNT_JSON");
  if (!raw) return null;
  try {
    const sa = JSON.parse(raw);
    if (!sa.client_email || !sa.private_key) return null;
    return sa;
  } catch {
    return null;
  }
}

async function getAccessToken() {
  const now = Date.now();
  if (cachedToken && cachedToken.expiresAtMs > now + 60_000) {
    return cachedToken.accessToken;
  }
  const sa = getServiceAccount();
  if (!sa) throw new Error("FIREBASE_SERVICE_ACCOUNT_JSON is missing or invalid");
  const tokenUri = sa.token_uri || TOKEN_URL;
  const iat = Math.floor(now / 1000);
  const exp = iat + 3600;
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const unsigned = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({
    iss: sa.client_email,
    scope: DATASTORE_SCOPE,
    aud: tokenUri,
    exp,
    iat,
  })}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned, "utf8"), sa.private_key);
  const jwt = `${unsigned}.${signature.toString("base64url")}`;
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion: jwt,
    }).toString(),
  });
  if (!res.ok) throw new Error(`token exchange failed: HTTP ${res.status}`);
  const data = await res.json();
  cachedToken = {
    accessToken: data.access_token,
    expiresAtMs: now + (data.expires_in ? data.expires_in * 1000 : 3_600_000),
  };
  return cachedToken.accessToken;
}

async function firestoreFetch(path, method, body) {
  const token = await getAccessToken();
  return fetch(`${FIRESTORE_BASE}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

function digitsOnly(s) {
  return (s || "").replace(/\D/g, "");
}

async function findPatientByPhone(fromDigits) {
  const variants = [];
  const add = (v) => {
    if (v && !variants.includes(v)) variants.push(v);
  };
  add(fromDigits);
  if (fromDigits.startsWith("91") && fromDigits.length === 12) {
    add(fromDigits.slice(2));
    add(`+${fromDigits}`);
  } else if (fromDigits.length === 10) {
    add(`91${fromDigits}`);
    add(`+91${fromDigits}`);
  }
  for (const v of variants) {
    try {
      const res = await firestoreFetch(":runQuery", "POST", {
        structuredQuery: {
          from: [{ collectionId: "patients" }],
          where: {
            fieldFilter: {
              field: { fieldPath: "phone" },
              op: "EQUAL",
              value: { stringValue: v },
            },
          },
          limit: 1,
        },
      });
      if (!res.ok) continue;
      const rows = await res.json();
      for (const row of rows || []) {
        const doc = row.document;
        if (doc) {
          const f = doc.fields || {};
          return {
            name: f.name && f.name.stringValue ? f.name.stringValue : null,
            serial: f.serial && f.serial.stringValue ? f.serial.stringValue : null,
          };
        }
      }
    } catch {
    }
  }
  return { name: null, serial: null };
}

async function storeReply(reply) {
  const fields = {
    from: { stringValue: reply.from },
    patientName: reply.patientName
      ? { stringValue: reply.patientName }
      : { nullValue: null },
    patientSerial: reply.patientSerial
      ? { stringValue: reply.patientSerial }
      : { nullValue: null },
    messageId: { stringValue: reply.messageId },
    text: { stringValue: reply.text },
    messageType: { stringValue: reply.messageType },
    receivedAt: { timestampValue: reply.receivedAtIso },
    notified: { booleanValue: false },
    direction: { stringValue: "inbound" },
  };
  const res = await firestoreFetch("/whatsapp_replies", "POST", { fields });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`Firestore write failed: HTTP ${res.status} ${detail.slice(0, 200)}`);
  }
  return res.json();
}

function messageText(msg) {
  const type = msg.type || "unknown";
  if (type === "text" && msg.text && typeof msg.text.body === "string") {
    return { type, text: msg.text.body };
  }
  const labels = {
    image: "[image]",
    video: "[video]",
    audio: "[voice/audio message]",
    document: "[document]",
    sticker: "[sticker]",
    location: "[location shared]",
    contacts: "[contact shared]",
    reaction: "[reaction]",
    interactive: "[button/list reply]",
    button: "[button reply]",
  };
  return { type, text: labels[type] || `[${type} message]` };
}

export const handler = async (event) => {
  const method = (event.httpMethod || "GET").toUpperCase();

  if (method === "GET") {
    const q = event.queryStringParameters || {};
    const verifyToken = env("WHATSAPP_VERIFY_TOKEN");
    if (
      q["hub.mode"] === "subscribe" &&
      verifyToken &&
      q["hub.verify_token"] === verifyToken &&
      q["hub.challenge"]
    ) {
      return {
        statusCode: 200,
        headers: { "Content-Type": "text/plain" },
        body: q["hub.challenge"],
      };
    }
    return { statusCode: 403, body: "Forbidden" };
  }

  if (method !== "POST") {
    return { statusCode: 405, body: "Method Not Allowed" };
  }

  let rawBody = event.body || "";
  if (event.isBase64Encoded) {
    rawBody = Buffer.from(rawBody, "base64").toString("utf8");
  }

  const appSecret = env("WHATSAPP_APP_SECRET");
  const signature =
    event.headers["x-hub-signature-256"] || event.headers["X-Hub-Signature-256"];
  if (appSecret) {
    if (!verifySignature(appSecret, rawBody, signature)) {
      console.error("whatsapp-webhook: signature verification failed");
      return { statusCode: 403, body: "Forbidden" };
    }
  } else {
    console.error("whatsapp-webhook: WHATSAPP_APP_SECRET is not set; skipping signature check");
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return { statusCode: 400, body: "Bad Request" };
  }

  const stored = [];
  try {
    const entries = Array.isArray(payload.entry) ? payload.entry : [];
    for (const entry of entries) {
      const changes = Array.isArray(entry.changes) ? entry.changes : [];
      for (const change of changes) {
        const value = change.value || {};
        const messages = Array.isArray(value.messages) ? value.messages : [];
        for (const msg of messages) {
          const from = (msg.from || "").toString();
          if (!from) continue;
          const { type, text } = messageText(msg);
          const tsSec = msg.timestamp
            ? parseInt(msg.timestamp, 10)
            : Math.floor(Date.now() / 1000);
          const receivedAtIso = new Date(tsSec * 1000).toISOString();
          const fromDigits = digitsOnly(from);
          let patient = { name: null, serial: null };
          try {
            patient = await findPatientByPhone(fromDigits);
          } catch (e) {
            console.error("whatsapp-webhook: patient lookup failed:", e.message || e);
          }
          const reply = {
            from: fromDigits || from,
            patientName: patient.name,
            patientSerial: patient.serial,
            messageId: msg.id || "",
            text,
            messageType: type,
            receivedAtIso,
          };
          try {
            await storeReply(reply);
            stored.push(reply.messageId);
          } catch (e) {
            console.error("whatsapp-webhook: store failed:", e.message || e);
          }
        }
      }
    }
  } catch (e) {
    console.error("whatsapp-webhook: processing error:", e.message || e);
  }

  return {
    statusCode: 200,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ received: true, stored: stored.length }),
  };
};
