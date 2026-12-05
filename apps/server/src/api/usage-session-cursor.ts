import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { EventId } from "@cow-harness/protocol";
import { ToolFailure } from "../tools/errors.js";

// Sparse pages may end on a candidate from a different session. Encrypt the
// anchor and authenticate its session/project scope instead of disclosing its
// ID. Cursors are intentionally invalidated by a server restart.
export function sessionUsageCursors() {
  const key = randomBytes(32);
  const associated = (projectId: string, sessionId: string) =>
    Buffer.from(JSON.stringify([projectId, sessionId]), "utf8");
  return {
    encode(id: string, projectId: string, sessionId: string): string {
      const nonce = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(associated(projectId, sessionId));
      const encrypted = Buffer.concat([cipher.update(id, "utf8"), cipher.final()]);
      return `s1.${Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString("base64url")}`;
    },
    decode(value: string, projectId: string, sessionId: string): string {
      try {
        if (!/^s1\.[A-Za-z0-9_-]{78}$/u.test(value)) throw new Error();
        const encoded = value.slice(3);
        const bytes = Buffer.from(encoded, "base64url");
        if (bytes.toString("base64url") !== encoded) throw new Error();
        const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
        decipher.setAAD(associated(projectId, sessionId));
        decipher.setAuthTag(bytes.subarray(12, 28));
        return EventId.parse(
          Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
        );
      } catch {
        throw new ToolFailure(
          "invalid_input",
          "Invalid session usage cursor. Reopen the session to refresh.",
        );
      }
    },
  };
}
