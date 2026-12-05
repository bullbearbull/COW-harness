import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { EventId } from "@cow-harness/protocol";
import { z } from "zod";
import { ToolFailure } from "../tools/errors.js";

const CursorData = z.tuple([EventId, z.iso.datetime(), z.iso.datetime()]);

/** Anchor IDs are already scoped to the project, but filters and date bounds
 * must be authenticated. An implicit rolling range is pinned on page one. */
export function usageErrorCursors() {
  const key = randomBytes(32);
  const signature = (body: string, project: string, source: string | undefined) =>
    createHmac("sha256", key)
      .update(JSON.stringify([project, source ?? null, body]))
      .digest();
  return {
    encode(id: string, from: string, to: string, project: string, source: string | undefined) {
      const body = Buffer.from(JSON.stringify([id, from, to]), "utf8").toString("base64url");
      return `e1.${body}.${signature(body, project, source).toString("base64url")}`;
    },
    decode(token: string, project: string, source: string | undefined) {
      try {
        if (!/^e1\.[A-Za-z0-9_-]{100,144}\.[A-Za-z0-9_-]{43}$/u.test(token)) throw new Error();
        const [, body = "", encodedMac = ""] = token.split(".");
        const mac = Buffer.from(encodedMac, "base64url");
        const decoded = Buffer.from(body, "base64url");
        if (
          decoded.toString("base64url") !== body ||
          mac.toString("base64url") !== encodedMac ||
          !timingSafeEqual(mac, signature(body, project, source))
        )
          throw new Error();
        const [id, from, to] = CursorData.parse(JSON.parse(decoded.toString("utf8")));
        return { id, from, to };
      } catch {
        throw new ToolFailure(
          "invalid_input",
          "This error cursor is not in the selected usage scope. Refresh the error list.",
        );
      }
    },
  };
}
