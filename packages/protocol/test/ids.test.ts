import { describe, expect, it } from "vitest";

import { ActorId, AnyId, EventId, ID_PREFIXES, idSchema, ULID_PATTERN } from "../src/index.js";

const ULID = "01JF3Q8Z7K2W9M4N5P6R7S8T9V";

describe("ULID_PATTERN", () => {
  it("accepts Crockford base32 with a 0-7 timestamp digit", () => {
    expect(ULID_PATTERN.test(ULID)).toBe(true);
    expect(ULID_PATTERN.test(`7${ULID.slice(1)}`)).toBe(true);
    expect(ULID_PATTERN.test(`0${"0".repeat(25)}`)).toBe(true);
  });

  it("rejects a leading 8 or 9, bad letters, lowercase and wrong length", () => {
    expect(ULID_PATTERN.test(`8${ULID.slice(1)}`)).toBe(false);
    expect(ULID_PATTERN.test(`9${ULID.slice(1)}`)).toBe(false);
    for (const bad of ["I", "L", "O", "U"]) {
      expect(ULID_PATTERN.test(`0${bad}${"0".repeat(24)}`)).toBe(false);
    }
    expect(ULID_PATTERN.test(ULID.toLowerCase())).toBe(false);
    expect(ULID_PATTERN.test(ULID.slice(1))).toBe(false);
    expect(ULID_PATTERN.test(`${ULID}0`)).toBe(false);
  });
});

describe("idSchema", () => {
  it("requires the prefix and a ULID", () => {
    for (const prefix of ID_PREFIXES) {
      const schema = idSchema(prefix);
      expect(schema.safeParse(`${prefix}_${ULID}`).success).toBe(true);
      expect(schema.safeParse(`xx_${ULID}`).success).toBe(false);
      expect(schema.safeParse(`${prefix}_${ULID.slice(1)}`).success).toBe(false);
      expect(schema.safeParse(ULID).success).toBe(false);
      expect(schema.safeParse(12).success).toBe(false);
    }
  });

  it("matches each named id to its own prefix", () => {
    expect(EventId.parse(`evt_${ULID}`)).toBe(`evt_${ULID}`);
    expect(EventId.safeParse(`prj_${ULID}`).success).toBe(false);
    expect(ActorId.safeParse(`act_${ULID}`).success).toBe(true);
  });

  it("accepts any known prefix in AnyId", () => {
    for (const prefix of ID_PREFIXES) {
      expect(AnyId.safeParse(`${prefix}_${ULID}`).success).toBe(true);
    }
    expect(AnyId.safeParse(`zzz_${ULID}`).success).toBe(false);
  });

  it("treats id types as plain strings", () => {
    const id: AnyId = `evt_${ULID}`;
    const assignable: string = id;
    expect(assignable).toBe(id);
  });
});
