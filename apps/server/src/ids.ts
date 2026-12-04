import { randomBytes } from "node:crypto";
import type { IdPrefix } from "@cow-harness/protocol";

/** Row IDs for the 05 §1 model tables, not used in protocol messages or tools. */
export type LocalIdPrefix = "mas" | "grp" | "pac" | "tem" | "lbl" | "men" | "lnk" | "doc" | "mem";

/** Crockford base32, the ULID alphabet. */
const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const TIME_LENGTH = 10;
const RANDOM_LENGTH = 16;
const MAX_TIME = 2 ** 48 - 1;

/** Where ids get their time and randomness. Tests pass fixed sources. */
export interface IdSource {
  now(): number; // milliseconds since the epoch
  random(bytes: number): Uint8Array;
}

export const systemIdSource: IdSource = {
  now: () => Date.now(),
  random: (bytes) => randomBytes(bytes),
};

/**
 * Makes ids of the form `<prefix>_<ULID>` (03 §1). ULIDs from one generator
 * sort in creation order: within the same millisecond the random part is
 * incremented instead of drawn again, and a clock that goes back is treated as
 * the last time seen.
 */
export class IdGenerator {
  readonly #source: IdSource;
  #lastTime = -1;
  #lastRandom: number[] = [];

  constructor(source: IdSource = systemIdSource) {
    this.#source = source;
  }

  next(prefix: IdPrefix | LocalIdPrefix): string {
    return `${prefix}_${this.ulid()}`;
  }

  ulid(): string {
    const now = Math.max(this.#source.now(), this.#lastTime);
    if (!Number.isInteger(now) || now < 0 || now > MAX_TIME) {
      throw new RangeError("clock time is outside the ULID range");
    }
    if (now === this.#lastTime) {
      this.#lastRandom = increment(this.#lastRandom);
    } else {
      this.#lastTime = now;
      this.#lastRandom = drawRandom(this.#source.random(10));
    }
    return encodeTime(now) + this.#lastRandom.map((digit) => ALPHABET[digit]).join("");
  }
}

function encodeTime(time: number): string {
  let rest = time;
  let out = "";
  for (let i = 0; i < TIME_LENGTH; i++) {
    out = ALPHABET[rest % 32] + out;
    rest = Math.floor(rest / 32);
  }
  return out;
}

/** 80 random bits as 16 base32 digits (5 bits each). */
function drawRandom(bytes: Uint8Array): number[] {
  if (bytes.length < 10) throw new RangeError("random source returned too few bytes");
  let bits = 0n;
  for (const byte of bytes.subarray(0, 10)) bits = (bits << 8n) | BigInt(byte);
  const digits: number[] = [];
  for (let i = RANDOM_LENGTH - 1; i >= 0; i--) digits.push(Number((bits >> BigInt(i * 5)) & 31n));
  return digits;
}

function increment(digits: number[]): number[] {
  const next = [...digits];
  for (let i = next.length - 1; i >= 0; i--) {
    const digit = next[i] ?? 0;
    if (digit < 31) {
      next[i] = digit + 1;
      return next;
    }
    next[i] = 0;
  }
  throw new RangeError("ULID random part overflowed within one millisecond");
}
