import { ID_PREFIXES, type IdPrefix, ULID_PATTERN } from "./ids.js";

/**
 * 06 §2. Models never see real ids. Within one agent turn the engine shows each
 * id as a short alias (`m_1` for a message, `t_1` for a thread, …) and turns
 * aliases in tool inputs back into ids before it validates them. Training
 * samples use the same aliases, so a model trained on them and a model served
 * by the engine see the same tool definitions.
 */
export const ALIAS_LETTERS: Readonly<Record<IdPrefix, string>> = {
  evt: "m",
  thr: "t",
  iss: "i",
  dec: "d",
  act: "a",
  ses: "s",
  cmt: "c",
  prj: "p",
  acv: "v",
};

/** An alias: one letter, `_`, then a number from 1. */
export const ALIAS_PATTERN = /^[a-z]_[1-9][0-9]*$/;

const ULID_SOURCE = ULID_PATTERN.source.slice(1, -1);

/** The JSON Schema `pattern` that `idSchema(prefix)` produces, mapped to its alias pattern. */
const ID_PATTERN_TO_ALIAS = new Map<string, string>(
  ID_PREFIXES.map((prefix) => [
    `^${prefix}_${ULID_SOURCE}$`,
    `^${ALIAS_LETTERS[prefix]}_[1-9][0-9]*$`,
  ]),
);

/**
 * Returns a copy of a JSON Schema in which every id `pattern` is replaced by the
 * pattern of its alias (for example `^evt_…$` becomes `^m_[1-9][0-9]*$`).
 */
export function aliasIdPatterns<T>(schema: T): T {
  if (Array.isArray(schema)) {
    return schema.map((item) => aliasIdPatterns(item)) as T;
  }
  if (schema !== null && typeof schema === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(schema)) {
      const alias =
        key === "pattern" && typeof value === "string" && ID_PATTERN_TO_ALIAS.get(value);
      out[key] = alias || aliasIdPatterns(value);
    }
    return out as T;
  }
  return schema;
}

/**
 * Two-way map between ids and aliases for one agent turn (06 §2). Aliases are
 * numbered per letter in the order ids are first shown.
 */
export class AliasTable {
  readonly #byId = new Map<string, string>();
  readonly #byAlias = new Map<string, string>();
  readonly #next = new Map<string, number>();

  /** The alias of an id, creating one if needed. Strings that are not ids pass through. */
  alias(id: string): string {
    const known = this.#byId.get(id);
    if (known !== undefined) return known;
    const prefix = idPrefixOf(id);
    if (prefix === undefined) return id;
    const letter = ALIAS_LETTERS[prefix];
    const n = (this.#next.get(letter) ?? 0) + 1;
    this.#next.set(letter, n);
    const alias = `${letter}_${n}`;
    this.#byId.set(id, alias);
    this.#byAlias.set(alias, id);
    return alias;
  }

  /** The id of a known alias. Anything else is returned unchanged for the schema to judge. */
  resolve(value: string): string {
    return this.#byAlias.get(value) ?? value;
  }

  /** Replaces every id string inside a JSON value with its alias. */
  aliasDeep<T>(value: T): T {
    return mapStrings(value, (s) => this.alias(s));
  }

  /** Replaces every known alias string inside a JSON value with its id. */
  resolveDeep<T>(value: T): T {
    return mapStrings(value, (s) => (ALIAS_PATTERN.test(s) ? this.resolve(s) : s));
  }
}

const ANY_ID = new RegExp(`^(${ID_PREFIXES.join("|")})_${ULID_SOURCE}$`);

function idPrefixOf(value: string): IdPrefix | undefined {
  const match = ANY_ID.exec(value);
  return match ? (match[1] as IdPrefix) : undefined;
}

function mapStrings<T>(value: T, f: (s: string) => string): T {
  if (typeof value === "string") return f(value) as T;
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, f)) as T;
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = mapStrings(item, f);
    return out as T;
  }
  return value;
}
