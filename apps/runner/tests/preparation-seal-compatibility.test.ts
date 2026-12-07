import { expect, it } from "vitest";
import { RunnerClient } from "../src/client.js";
import { RunnerRouteUnsupported } from "../src/errors.js";

it.each([
  [404, "not_found", "The route does not exist.", true],
  [404, "not_found", "The workspace does not exist.", false],
  [404, "forbidden", "The route does not exist.", false],
  [500, "not_found", "The route does not exist.", false],
] as const)(
  "classifies seal-route support only with the exact response (%s/%s/%s)",
  async (status, code, message, unsupported) => {
    const client = new RunnerClient({
      baseUrl: "http://127.0.0.1:8765",
      token: "fixture-only",
      fetch: async () => Response.json({ error: { code, message, retryable: false } }, { status }),
    });
    const result = client.verifyPreparationSeal({
      issueId: "iss_fixture",
      sessionId: "ses_fixture",
    });
    if (unsupported) await expect(result).rejects.toBeInstanceOf(RunnerRouteUnsupported);
    else await expect(result).rejects.not.toBeInstanceOf(RunnerRouteUnsupported);
  },
);
