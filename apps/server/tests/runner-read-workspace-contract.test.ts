import { expect, it, vi } from "vitest";
import { configureRunner, RunnerReadOnlyWorkspace } from "../src/workers/runner-workspace.js";

it("pins each read borrow to its resolved commit without creating, moving, or removing a checkout", async () => {
  const stagedHead = "a".repeat(40);
  let selectedHead = stagedHead;
  const fetch = vi.fn<typeof globalThis.fetch>(async (url) => {
    const path = new URL(String(url)).pathname;
    if (path === "/v1/health") return Response.json({ ok: true, readOnlyDetachedHead: true });
    expect(["/v1/tools/git_status", "/v1/tools/read_file"]).toContain(path);
    return Response.json({
      result: path.endsWith("read_file") ? { content: "synthetic fixture" } : {},
      detachedHead: stagedHead,
    });
  });
  const { client, probe } = configureRunner(
    {
      COW_RUNNER_URL: "https://runner.example.invalid",
      COW_RUNNER_READ_TOKEN: "synthetic-runner-read-token",
    },
    fetch,
  );
  if (client === undefined || probe === undefined) throw new Error("Missing runner fixture");
  const workspace = new RunnerReadOnlyWorkspace({
    client,
    probe,
    readHead: async () => selectedHead,
  });
  const input = { sessionId: "ses_first", issueId: "iss_fixture", branch: null, baseRef: "main" };
  const signal = new AbortController().signal;
  await expect(workspace.prepare(input, signal)).resolves.toEqual({ head: stagedHead });

  selectedHead = "b".repeat(40);
  await expect(
    workspace.call(input.sessionId, "read_file", { path: "readme.txt" }),
  ).resolves.toEqual({ content: "synthetic fixture" });
  await expect(workspace.stopAll(input.sessionId)).resolves.toEqual({ stopped: 0 });
  await expect(workspace.call(input.sessionId, "read_file", {})).rejects.toThrow("no verified");
  await expect(workspace.prepare({ ...input, sessionId: "ses_next" }, signal)).rejects.toThrow(
    "did not confirm the read",
  );
  expect(
    fetch.mock.calls.map(([url, options]) => [
      new URL(String(url)).pathname,
      options?.body === undefined
        ? undefined
        : JSON.parse(String(options.body)).expectedDetachedHead,
    ]),
  ).toEqual([
    ["/v1/health", undefined],
    ["/v1/tools/git_status", stagedHead],
    ["/v1/tools/read_file", stagedHead],
    ["/v1/health", undefined],
    ["/v1/tools/git_status", selectedHead],
  ]);
});
