/**
 * The derived `Idempotency-Key` of a send (plan M7.10).
 *
 * WHY. A model repeats itself: it calls the send tool twice in one turn, or
 * retries after a dropped connection. The backend replays an identical call
 * within ten minutes when it carries the same `Idempotency-Key`, so the package
 * derives that key from what the call means. The backend derives the same kind
 * of key for a caller that sent none (`agentIdempotencyKey` middleware), so the
 * protection holds for `curl` and for forks too; the package sends its own so
 * an older backend deduplicates as well. A caller supplied key always wins on
 * the backend, so the two derivations never need to agree.
 *
 * THE KEY. HMAC-SHA256, in hex, of
 *   route | from | normalized contact | canonical body
 * keyed with the credential. Keyed, not a plain hash with the credential in
 * the text, so the key reveals nothing about the credential and cannot be
 * tested against guesses of it; and the credential is part of the key, so two
 * credentials never share one. Inside a part, `|` and `%` are written as `%7C`
 * and `%25`, so two different calls cannot produce the same text.
 *
 * WHAT THE CREDENTIAL IS. Any string that is stable for one credential and
 * different for another. Over stdio and with an agent key on the remote
 * endpoint it is the key itself (the REST API does not return a credential
 * id); stage 2 passes the grant's stable id, because its internal token
 * changes every five minutes.
 *
 * A call with no usable recipient has no key: the route refuses it with its
 * own 400, and a key derived from garbage would only pin that refusal.
 */
import { createHmac } from "node:crypto";

/** A BSUID, the same shape the backend accepts (`US.13491208655302741918`). */
const BSUID_PATTERN = /^[A-Z]{2}\.[A-Za-z0-9]{1,160}$/;

export interface IdempotencyInput {
  /** Stable for one credential; see the module comment. */
  readonly credential: string;
  /** The REST route, for example `/api/v1/send/messages`. A query string is ignored. */
  readonly route: string;
  /** The sending number, digits with the country code. Empty when the route has none. */
  readonly from: string;
  /** The recipient exactly as the tool received it: a phone number or a BSUID. */
  readonly contact: string;
  /** The JSON body of the REST call. Field order does not matter. */
  readonly body: unknown;
}

/** Sorts the object keys of a value that is already plain JSON data. */
const sortedJson = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const pairs = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${sortedJson(record[key])}`);
    return `{${pairs.join(",")}}`;
  }
  return JSON.stringify(value);
};

/**
 * A stable text for a JSON value: object keys sorted, so two encodings of one
 * payload agree. The text is taken from the value as it goes on the wire (the
 * result of `JSON.stringify`): a field that is `undefined` is dropped and a
 * `toJSON` object such as a `Date` is written as its JSON form, so two bodies
 * that differ on the wire never share a text. A value with no JSON form reads
 * as `null`.
 */
export const canonicalJson = (value: unknown): string => {
  const wire = JSON.stringify(value);
  return wire === undefined ? "null" : sortedJson(JSON.parse(wire));
};

/**
 * The form in which the backend stores a recipient, so that the same person
 * written two ways derives one key: digits only, and a Brazilian mobile number
 * without its ninth digit (55 + DD + 9 + eight digits becomes 55 + DD + eight
 * digits). A BSUID stays as it is. Null when the text names nobody.
 */
export const normalizeContact = (raw: string): string | null => {
  const text = raw.trim();
  if (text === "") return null;
  if (BSUID_PATTERN.test(text)) return text;
  const digits = text.replace(/\D/g, "");
  if (digits === "") return null;
  if (digits.length === 13 && digits.startsWith("55") && digits[4] === "9") {
    return digits.slice(0, 4) + digits.slice(5);
  }
  return digits;
};

const escapePart = (value: string): string => value.replace(/%/g, "%25").replace(/\|/g, "%7C");

const routeWithoutQuery = (route: string): string => route.split(/[?#]/)[0] ?? "";

/**
 * The idempotency key of a send, 64 lowercase hex characters, or null when the
 * recipient cannot be normalized.
 */
export const deriveIdempotencyKey = (input: IdempotencyInput): string | null => {
  if (input.credential === "") throw new TypeError("A credential is needed to derive an idempotency key.");
  const contact = normalizeContact(input.contact);
  if (contact === null) return null;
  const text = [routeWithoutQuery(input.route), input.from.trim(), contact, canonicalJson(input.body)]
    .map(escapePart)
    .join("|");
  return createHmac("sha256", input.credential).update(text).digest("hex");
};
