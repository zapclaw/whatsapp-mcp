/**
 * The requestState codec of held sends (plan M3, M7.9, M14).
 *
 * When a send is held for a person's approval, a modern era client that declared URL
 * elicitation gets an `inputRequired` result whose `requestState` this module mints. The client
 * echoes that string back on its retry, so on re-entry it is attacker controlled input. It is
 * sealed with the SDK's HMAC-SHA256 codec (`createRequestStateCodec`) and checked by `verify`,
 * which the server passes as `ServerOptions.requestState.verify`: the SDK then answers anything
 * this module refuses with -32602 before any tool handler runs.
 *
 * WHAT THE PAYLOAD CARRIES. Exactly three fields: the hold id, a hash of the credential and an
 * expiry 60 minutes after minting. The payload is signed, not encrypted (the client can read
 * it), so nothing else ever goes in: no phone number, no message text, no key.
 *
 * THE CREDENTIAL ID HASH. The codec is bound to the stable id of the credential, never to the
 * bearer string: the agent key id (from GET /api/v1/key) for an agent key, on stdio or HTTP, and
 * the grant id that introspection resolves for an OAuth access token. An access token lives one
 * hour and is replaced on refresh while a hold (and its state) lives 60 minutes, so a state bound
 * to the bearer would die on the client's retry; bound to the grant it survives the refresh and
 * still refuses every other credential. The hash is HMAC-SHA256 of "<kind>:<id>" under a key
 * derived from the state secret, never a plain hash, so the value reveals nothing about the id
 * and cannot be tested against guesses. One codec is created per credential (the stdio process
 * has one key; the HTTP factory builds one server per request, with the id its auth resolved). An
 * id that starts with "zc_" (an agent key, a live key or an internal token) is refused at
 * construction, so a bearer passed by mistake fails loudly instead of binding to the token.
 *
 * THE WIRE STRING. "v1.<body>.<mac>", base64url without padding. The SDK codec decodes the MAC
 * leniently (padding, whitespace and the unused low bits of the last character are ignored), so
 * `verify` first requires the canonical form: the exact shape with a 43 character MAC that
 * re-encodes to itself. One hold therefore has exactly one valid string per mint, and a future
 * replay or single use cache keyed on the string cannot be bypassed with a sibling encoding.
 *
 * KEYS. The state secret (32 random bytes, MCP_STATE_SECRET in serve mode, random per process in
 * stdio mode) is never used directly: HKDF-SHA256 derives one key for the codec MAC and another
 * for the credential hash, so neither use can be turned against the other.
 *
 * Every refusal throws the same ProtocolError (-32602, "Invalid or expired requestState"); the
 * reason never reaches the client and no error carries the state, the payload or the credential.
 */
import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import {
  ProtocolError,
  ProtocolErrorCode,
  createRequestStateCodec,
  type ServerContext,
} from "@modelcontextprotocol/server";

/** How long a minted requestState stays valid: 60 minutes, the life of a hold (plan M7.9). */
export const REQUEST_STATE_TTL_SECONDS = 3600;

/** Smallest state secret accepted, in bytes (the SDK codec refuses shorter keys too). */
export const MIN_STATE_SECRET_BYTES = 32;

/**
 * Longest echoed state accepted, in characters. A real one is about 230 characters; anything
 * far longer is refused before any MAC work.
 */
export const MAX_REQUEST_STATE_LENGTH = 1024;

/** Allowed clock skew, in seconds, when checking that a payload expiry is not too far ahead. */
export const STATE_CLOCK_SKEW_SECONDS = 60;

/** The fixed message of every refusal, the same text the SDK seam puts on the wire. */
export const INVALID_REQUEST_STATE_MESSAGE = "Invalid or expired requestState";

/** HKDF labels: one derived key per use of the state secret. */
const CODEC_KEY_INFO = "zapclaw.mcp.requestState.codec.v1";
const CREDENTIAL_KEY_INFO = "zapclaw.mcp.requestState.credential.v1";

/** A hold id: a lowercase UUID, as the HeldForApproval body carries it. */
export const HOLD_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A credential hash: 32 bytes as unpadded base64url. */
const CREDENTIAL_HASH_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** The canonical wire string: prefix, unpadded base64url body, 43 character MAC (32 bytes). */
const WIRE_STATE_PATTERN = /^v1\.[A-Za-z0-9_-]+\.([A-Za-z0-9_-]{43})$/;

/** A credential id: a UUID or another short opaque id, base64url characters only. */
const CREDENTIAL_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Prefixes of ZapClaw bearer secrets (agent, live and internal tokens): never an id. */
const BEARER_PREFIX = "zc_";

/** Which kind of credential an id names, as the hold's (credential type, credential id) pair. */
export type CredentialKind = "agent_key" | "oauth_grant";

const CREDENTIAL_KINDS: readonly CredentialKind[] = ["agent_key", "oauth_grant"];

/** The stable identity a state is bound to. Never a bearer string. */
export interface CredentialRef {
  /** "agent_key" for an agent key (stdio or HTTP), "oauth_grant" for an OAuth access token. */
  readonly kind: CredentialKind;
  /** The agent key id from GET /api/v1/key, or the grant id introspection resolved. */
  readonly id: string;
}

/** The payload of a held send's requestState: exactly these three fields. */
export interface HoldRequestState {
  /** The hold id (lowercase UUID). */
  readonly holdId: string;
  /** HMAC of the credential under the derived credential key, unpadded base64url. */
  readonly credentialHash: string;
  /** Unix seconds after which the state is refused. */
  readonly expiresAt: number;
}

/** Options of {@link createHoldStateCodec}. */
export interface HoldStateCodecOptions {
  /** The state secret: at least 32 bytes (config.ts loads exactly 32). */
  readonly secret: Uint8Array;
  /**
   * The credential's stable id: the agent key id, or the OAuth grant id resolved through
   * introspection; never the bearer, which an OAuth refresh replaces while a hold is open. Only
   * its keyed hash leaves this module.
   */
  readonly credential: CredentialRef;
}

/** The codec for one credential. */
export interface HoldStateCodec {
  /** The keyed hash of this codec's credential. */
  readonly credentialHash: string;
  /** Seals a hold id into the wire string a handler returns from `inputRequired({ requestState })`. */
  mint(holdId: string): Promise<string>;
  /**
   * Verifies an echoed state and returns its payload. Throws the -32602 ProtocolError on any
   * failure: malformed or non-canonical, too long, bad MAC, expired, another credential,
   * unexpected fields.
   * Pass it as `ServerOptions.requestState.verify`.
   */
  verify(state: string, ctx?: ServerContext): Promise<HoldRequestState>;
  /**
   * Re-checks a payload the SDK seam already decoded (defense in depth for the handler): exact
   * fields, a valid hold id, this credential and an unexpired, plausible expiry. Throws the
   * -32602 ProtocolError otherwise.
   */
  checkPayload(value: unknown): HoldRequestState;
}

/** The single refusal of this module: -32602 with the fixed message and no detail. */
export const invalidRequestStateError = (): ProtocolError =>
  new ProtocolError(ProtocolErrorCode.InvalidParams, INVALID_REQUEST_STATE_MESSAGE, {
    reason: "invalid_request_state",
  });

const deriveKey = (secret: Uint8Array, info: string): Buffer =>
  Buffer.from(hkdfSync("sha256", secret, Buffer.alloc(0), info, 32));

const checkSecret = (secret: unknown): Uint8Array => {
  if (!(secret instanceof Uint8Array) || secret.byteLength < MIN_STATE_SECRET_BYTES) {
    throw new RangeError(`The requestState secret must be at least ${MIN_STATE_SECRET_BYTES} bytes.`);
  }
  return secret;
};

/** Checks a credential reference and returns the string its hash covers: "<kind>:<id>". */
const credentialSubject = (credential: unknown): string => {
  if (credential === null || typeof credential !== "object") {
    throw new TypeError("The requestState codec needs a credential { kind, id }.");
  }
  const { kind, id } = credential as { kind?: unknown; id?: unknown };
  if (typeof kind !== "string" || !CREDENTIAL_KINDS.includes(kind as CredentialKind)) {
    throw new TypeError("The credential kind is agent_key or oauth_grant.");
  }
  if (typeof id !== "string" || !CREDENTIAL_ID_PATTERN.test(id)) {
    throw new TypeError("The credential id is a short opaque id, such as a UUID.");
  }
  if (id.toLowerCase().startsWith(BEARER_PREFIX)) {
    throw new TypeError("Pass the credential id, never the bearer.");
  }
  return `${kind}:${id}`;
};

/**
 * The keyed hash of a credential id under the state secret: HMAC-SHA256 of "<kind>:<id>" with
 * the derived credential key, unpadded base64url. Deterministic for one secret and credential.
 */
export const hashCredential = (secret: Uint8Array, credential: CredentialRef): string => {
  const key = deriveKey(checkSecret(secret), CREDENTIAL_KEY_INFO);
  return createHmac("sha256", key).update(credentialSubject(credential), "utf8").digest("base64url");
};

/**
 * True when `state` has the exact canonical wire form: the shape, and a MAC whose 43 characters
 * re-encode to themselves (no sibling last character, no padding, no whitespace).
 */
const isCanonicalWire = (state: string): boolean => {
  const match = WIRE_STATE_PATTERN.exec(state);
  if (match === null) return false;
  const mac = match[1] as string;
  return Buffer.from(mac, "base64url").toString("base64url") === mac;
};

const nowSeconds = (): number => Math.floor(Date.now() / 1000);

const sameHash = (a: string, b: string): boolean => {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
};

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype;

const PAYLOAD_KEYS = ["credentialHash", "expiresAt", "holdId"] as const;

/**
 * Builds the codec of one credential. The SDK codec carries its own 60 minute expiry in the
 * envelope; the payload repeats it so a handler reading the decoded state sees it too, and both
 * are checked.
 */
export const createHoldStateCodec = (options: HoldStateCodecOptions): HoldStateCodec => {
  const secret = checkSecret(options.secret);
  const credentialHash = hashCredential(secret, options.credential);
  const sdkCodec = createRequestStateCodec<unknown>({
    key: deriveKey(secret, CODEC_KEY_INFO),
    ttlSeconds: REQUEST_STATE_TTL_SECONDS,
  });

  const checkPayload = (value: unknown): HoldRequestState => {
    if (!isPlainObject(value)) throw invalidRequestStateError();
    const keys = Object.keys(value).sort();
    if (keys.length !== PAYLOAD_KEYS.length || keys.some((k, i) => k !== PAYLOAD_KEYS[i])) {
      throw invalidRequestStateError();
    }
    const { holdId, credentialHash: hash, expiresAt } = value;
    if (typeof holdId !== "string" || !HOLD_ID_PATTERN.test(holdId)) throw invalidRequestStateError();
    if (typeof hash !== "string" || !CREDENTIAL_HASH_PATTERN.test(hash)) throw invalidRequestStateError();
    if (!sameHash(hash, credentialHash)) throw invalidRequestStateError();
    if (typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt)) throw invalidRequestStateError();
    const now = nowSeconds();
    if (expiresAt < now) throw invalidRequestStateError();
    if (expiresAt > now + REQUEST_STATE_TTL_SECONDS + STATE_CLOCK_SKEW_SECONDS) {
      throw invalidRequestStateError();
    }
    return { holdId, credentialHash: hash, expiresAt };
  };

  return {
    credentialHash,

    async mint(holdId: string): Promise<string> {
      if (typeof holdId !== "string" || !HOLD_ID_PATTERN.test(holdId)) {
        throw new TypeError("A hold id is a lowercase UUID.");
      }
      const payload: HoldRequestState = {
        holdId,
        credentialHash,
        expiresAt: nowSeconds() + REQUEST_STATE_TTL_SECONDS,
      };
      return sdkCodec.mint(payload);
    },

    async verify(state: string, ctx?: ServerContext): Promise<HoldRequestState> {
      if (typeof state !== "string" || state.length === 0 || state.length > MAX_REQUEST_STATE_LENGTH) {
        throw invalidRequestStateError();
      }
      if (!isCanonicalWire(state)) throw invalidRequestStateError();
      let decoded: unknown;
      try {
        // No bind callback is configured, so the SDK codec never reads ctx.
        decoded = await sdkCodec.verify(state, ctx as ServerContext);
      } catch {
        throw invalidRequestStateError();
      }
      return checkPayload(decoded);
    },

    checkPayload,
  };
};
