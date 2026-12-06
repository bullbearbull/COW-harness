import { describe, expect, it, vi } from "vitest";
import { BUNDLE_TYPE } from "../src/bundles.js";
import { RunnerClient } from "../src/client.js";

const MiB = 1024 * 1024;

function fixture(chunks: readonly Uint8Array[], headers?: HeadersInit, status = 200) {
  let reads = 0;
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const bytes = chunks[reads++];
          if (bytes === undefined) controller.close();
          else controller.enqueue(bytes);
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
    headers === undefined ? { status } : { headers, status },
  );
  const client = new RunnerClient({
    baseUrl: "http://127.0.0.1:8765",
    token: "fixture-only",
    fetch: async () => response,
  });
  return { client, cancel, reads: () => reads };
}

describe("Runner client response bounds", () => {
  it.each(["read", "write"] as const)(
    "cancels a large decoded %s JSON response without treating it as success",
    async (access) => {
      const space = new Uint8Array(MiB).fill(32);
      const json = new TextEncoder().encode(access === "read" ? '{"ok":true}' : "{}");
      const f = fixture([...Array<Uint8Array>(33).fill(space), json], {
        "content-length": String(json.byteLength),
      });
      const result = access === "read" ? f.client.health() : f.client.reset("fixture", "fixture");
      await expect(result).rejects.toMatchObject({
        error: {
          code: "upstream",
          retryable: access === "read",
          message:
            access === "read"
              ? "The runner returned an invalid response."
              : "The runner response could not be read; the request outcome is unknown.",
        },
      });
      expect(f.reads()).toBe(33);
      expect(f.cancel).toHaveBeenCalledOnce();
    },
  );

  it("cancels workspace status beyond its own success limit with the existing error", async () => {
    const chunk = new Uint8Array(MiB).fill(32);
    const f = fixture(Array<Uint8Array>(130).fill(chunk));
    await expect(f.client.status("fixture")).rejects.toMatchObject({
      error: {
        code: "upstream",
        message: "The runner returned an invalid response.",
        retryable: true,
      },
    });
    expect(f.reads()).toBe(129);
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("cancels oversized discard responses with the existing unknown-outcome error", async () => {
    const chunk = new Uint8Array(MiB).fill(32);
    const f = fixture(Array<Uint8Array>(130).fill(chunk));
    await expect(f.client.discard("fixture")).rejects.toMatchObject({
      error: {
        code: "upstream",
        message: "The runner response could not be read; the request outcome is unknown.",
        retryable: false,
      },
    });
    expect(f.reads()).toBe(129);
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it.each([
    ["commits", { commits: [] }],
    ["git_status", { result: { changed: [] } }],
    ["git_log", { result: [] }],
    ["git_commit", { result: { sha: "a".repeat(40), filesChanged: [] } }],
  ] as const)("allows a bounded large %s Git report", async (route, body) => {
    const chunk = new Uint8Array(MiB).fill(32);
    const last = new TextEncoder().encode(JSON.stringify(body));
    const f = fixture([...Array<Uint8Array>(33).fill(chunk), last]);
    const result =
      route === "commits"
        ? f.client.commitsSince("fixture", "a".repeat(40))
        : f.client.call({ tool: route, issueId: "fixture", sessionId: "ses_fixture", input: {} });
    await expect(result).resolves.toEqual(body);
    expect(f.cancel).not.toHaveBeenCalled();
  });

  it("caps large error replies before parsing", async () => {
    const f = fixture(
      Array<Uint8Array>(5).fill(new Uint8Array(64 * 1024).fill(32)),
      undefined,
      502,
    );
    await expect(f.client.health()).rejects.toMatchObject({
      error: { code: "upstream", retryable: true },
    });
    expect(f.reads()).toBe(3);
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("does not change the binary bundle limit or its error", async () => {
    const bytes = new Uint8Array(MiB);
    const f = fixture(Array<Uint8Array>(66).fill(bytes), { "content-type": BUNDLE_TYPE });
    await expect(
      f.client.exportBundle({
        issueId: "fixture",
        sessionId: "fixture",
        generation: "fixture",
        branch: "fixture",
        base: "fixture",
        head: "fixture",
      }),
    ).rejects.toMatchObject({ error: { code: "limit" } });
    expect(f.reads()).toBe(65);
    expect(f.cancel).toHaveBeenCalledOnce();
  });

  it("accepts normal split JSON with a byte order mark and multibyte text", async () => {
    const text = new TextEncoder().encode(`\uFEFF${JSON.stringify({ path: "/fixture/한글" })}`);
    const f = fixture(Array.from(text, (byte) => Uint8Array.of(byte)));
    await expect(f.client.ensureRepo("fixture", "sha1")).resolves.toEqual({
      path: "/fixture/한글",
    });
    expect(f.cancel).not.toHaveBeenCalled();
  });
});
