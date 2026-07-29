import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Signs/verifies the connector OAuth `state` parameter (T7, arch §5.1: "`state` firmado ligado al
 * `userId`"). HMAC-SHA256 over a JSON payload — no session storage, no DB round-trip needed to
 * validate a callback. `PURPOSE_TAG` is mixed into the signed message so this signature can never
 * be confused with better-auth's own use of the same underlying secret (`BETTER_AUTH_SECRET`, see
 * `./env.ts`), even though both derive from the same key material.
 */
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes — long enough for the Notion page-picker, short enough to limit replay.
const PURPOSE_TAG = "connectors:notion:state:v1";

interface StatePayload {
  userId: string;
  exp: number; // unix ms
  nonce: string;
}

export class InvalidStateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidStateError";
  }
}

function sign(secret: string, payloadB64: string): string {
  return createHmac("sha256", secret).update(`${PURPOSE_TAG}:${payloadB64}`).digest("base64url");
}

export function signState(params: { userId: string; secret: string; ttlMs?: number }): string {
  const payload: StatePayload = {
    userId: params.userId,
    exp: Date.now() + (params.ttlMs ?? DEFAULT_TTL_MS),
    nonce: randomBytes(16).toString("hex"),
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = sign(params.secret, payloadB64);

  return `${payloadB64}.${signature}`;
}

/**
 * Verifies signature + expiry and returns the bound `userId`. Throws `InvalidStateError` (never a
 * generic `Error`) on any failure — malformed shape, bad signature, or expiry — so callers can
 * catch one specific type and respond 400 without needing to inspect the message.
 */
export function verifyState(params: { state: string; secret: string }): { userId: string } {
  const parts = params.state.split(".");
  if (parts.length !== 2) {
    throw new InvalidStateError("Malformed state parameter");
  }
  const [payloadB64, signature] = parts as [string, string];

  const expectedSignature = sign(params.secret, payloadB64);
  const provided = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);

  // Length check before timingSafeEqual: it throws on mismatched lengths rather than returning
  // false, so a length mismatch must be treated as "invalid" up front, not left to throw past this
  // function as a different error type.
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    throw new InvalidStateError("State signature mismatch");
  }

  let payload: StatePayload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as StatePayload;
  } catch {
    throw new InvalidStateError("Malformed state payload");
  }

  if (typeof payload.userId !== "string" || typeof payload.exp !== "number") {
    throw new InvalidStateError("Malformed state payload");
  }

  if (Date.now() > payload.exp) {
    throw new InvalidStateError("State has expired");
  }

  return { userId: payload.userId };
}
