import { once } from "node:events";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { BUNDLE_LIMIT, IMPORT_BUNDLE } from "../src/bundles.js";
import { createRunnerHandler, ProcessTracker, RunnerClient } from "../src/index.js";
import { git, makeFixture } from "./fixture.js";

it("transfers only a validated Git branch across the authenticated generation boundary", async () => {
  const fixture = await makeFixture();
  const { ws, issueId, branch, repo, first, second } = fixture;
  const sessionId = "ses_bundle";
  const token = "fixture-bundle-token";
  const server = createServer(
    createRunnerHandler({ workspaces: ws, tracker: new ProcessTracker(), token }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing listener.");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const client = new RunnerClient({ baseUrl, token });
  const root = path.dirname(path.dirname(path.dirname(repo)));
  const origin = path.join(root, "origin");
  const bundle = path.join(root, "fixture.bundle");
  const additional = path.join(root, "additional.bundle");
  try {
    await client.prepare({ issueId, sessionId, branch, start: second });
    const source = await client.prepare({ issueId, sessionId, branch, start: second });
    const exported = await client.exportBundle({
      issueId,
      sessionId,
      generation: source.generation,
      branch,
      base: first,
      head: second,
    });
    await writeFile(bundle, exported);
    expect(git(origin, "bundle", "list-heads", bundle)).toBe(`${second} refs/heads/${branch}`);
    git(origin, "branch", "extra", first);
    git(origin, "branch", branch, second);
    git(origin, "bundle", "create", additional, "extra", branch);
    const receiver = await client.prepare({ issueId, sessionId, branch, start: first });
    const input = {
      issueId,
      sessionId,
      generation: receiver.generation,
      branch,
      base: first,
      head: second,
    };
    await expect(
      client.importBundle({ ...input, sessionId: "ses_wrong" }, exported),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(
      client.importBundle({ ...input, head: "1".repeat(40) }, exported),
    ).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(client.importBundle(input, await readFile(additional))).rejects.toMatchObject({
      error: { code: "conflict" },
    });
    await expect(
      client.importBundle(input, exported.subarray(0, exported.length - 20)),
    ).rejects.toMatchObject({
      error: { code: "invalid_input" },
    });
    git(origin, "checkout", "--orphan", "unrelated");
    git(origin, "commit", "--allow-empty", "-m", "Unrelated fixture history");
    const unrelatedHead = git(origin, "rev-parse", "HEAD");
    git(origin, "branch", "-f", branch, unrelatedHead);
    git(origin, "bundle", "create", additional, branch);
    await expect(
      client.importBundle({ ...input, head: unrelatedHead }, await readFile(additional)),
    ).rejects.toMatchObject({ error: { code: "conflict" } });

    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/octet-stream",
      "cow-issue": issueId,
      "cow-session": sessionId,
      "cow-generation": receiver.generation,
      "cow-base": first,
      "cow-head": second,
      "cow-branch": encodeURIComponent(branch),
    };
    const endpoint = `${baseUrl}${IMPORT_BUNDLE}`;
    const status = await new Promise((resolve, reject) => {
      const req = request(
        endpoint,
        {
          method: "POST",
          headers: { ...headers, "content-length": BUNDLE_LIMIT + 1 },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(status).toBe(413);

    const interrupted = request(endpoint, {
      method: "POST",
      headers: { ...headers, "content-length": exported.length },
    });
    interrupted.on("error", () => {});
    const closed = new Promise<void>((resolve) => interrupted.on("close", resolve));
    interrupted.write(exported.subarray(0, 20));
    await vi.waitFor(async () => {
      expect((await readdir(root)).some((name) => name.startsWith(".runner-bundle-"))).toBe(true);
    });
    interrupted.destroy();
    await closed;
    await vi.waitFor(async () => {
      expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual(
        [],
      );
    });
    expect(await client.status(issueId)).toMatchObject({ head: first, clean: true });
    expect(await client.importBundle(input, exported)).toEqual({ head: second });
    expect(await client.status(issueId)).toMatchObject({ head: second, clean: true });
    expect(await readFile(path.join(receiver.path, "tracked.txt"), "utf8")).toBe(
      "Second revision\n",
    );
    expect((await readdir(root)).filter((name) => name.startsWith(".runner-bundle-"))).toEqual([]);
  } finally {
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    });
  }
});
