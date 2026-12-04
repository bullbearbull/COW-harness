import { z } from "zod";

// Ids are a kind prefix joined to a ULID with an underscore (03 §1).
export const ID_PREFIXES = ["prj", "act", "thr", "iss", "cmt", "ses", "acv", "dec", "evt"] as const;

// A ULID is 26 Crockford base32 characters. The first character is 0-7 because
// it carries the top 3 bits of the 48-bit millisecond timestamp. I, L, O and U
// are not in the alphabet and lowercase is not accepted.
export const ULID_PATTERN = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;

const ULID_SOURCE = ULID_PATTERN.source.slice(1, -1);

export type IdPrefix = (typeof ID_PREFIXES)[number];

/** Schema for an id with the given prefix, e.g. `prj_01JF3Q2A4B5C6D7E8F9G0H1J2K`. */
export function idSchema(prefix: IdPrefix) {
  return z.string().regex(new RegExp(`^${prefix}_${ULID_SOURCE}$`));
}

export const ProjectId = idSchema("prj");
export type ProjectId = z.infer<typeof ProjectId>;

export const ActorId = idSchema("act");
export type ActorId = z.infer<typeof ActorId>;

export const ThreadId = idSchema("thr");
export type ThreadId = z.infer<typeof ThreadId>;

export const IssueId = idSchema("iss");
export type IssueId = z.infer<typeof IssueId>;

export const CommentId = idSchema("cmt");
export type CommentId = z.infer<typeof CommentId>;

export const SessionId = idSchema("ses");
export type SessionId = z.infer<typeof SessionId>;

export const ActivityId = idSchema("acv");
export type ActivityId = z.infer<typeof ActivityId>;

export const DecisionId = idSchema("dec");
export type DecisionId = z.infer<typeof DecisionId>;

export const EventId = idSchema("evt");
export type EventId = z.infer<typeof EventId>;

/** An id of any kind, e.g. where the docs only say `Id`. */
export const AnyId = z.string().regex(new RegExp(`^(?:${ID_PREFIXES.join("|")})_${ULID_SOURCE}$`));
export type AnyId = z.infer<typeof AnyId>;

// Compile-time check that the type is a plain string, as the issue requires.
const anyIdIsString: string = null as unknown as AnyId;
void anyIdIsString;
