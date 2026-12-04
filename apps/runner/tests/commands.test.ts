import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { observedCommandExit, verifyLinuxChildCwd } from "../src/commands.js";
import { ProcessTracker, runCommand } from "../src/index.js";
import { temp } from "./fixture.js";

async function context() {
  const { work, home } = await temp();
  return { worktree: work, home, sessionId: "ses_commands", tracker: new ProcessTracker() };
}

it("runs exactly allowlisted argv and captures exit information", async () => {
  const ctx = await context();
  expect(
    await runCommand(
      ctx,
      { allow: [{ program: "node", argsPrefix: ["-e"] }] },
      {
        argv: ["node", "-e", "console.log('output'); console.error('errors'); process.exit(4)"],
      },
    ),
  ).toMatchObject({
    exitCode: 4,
    signal: null,
    stdout: "output\n",
    stderr: "errors\n",
    timedOut: false,
  });
  for (const argv of [["unknown"], ["node", "--version"], ["./node"]]) {
    await expect(
      runCommand(ctx, { allow: [{ program: "node", argsPrefix: ["-e"] }] }, { argv }),
    ).rejects.toMatchObject({ error: { code: "forbidden" } });
  }
  await expect(
    runCommand(ctx, { allow: [{ program: "git" }] }, { argv: ["git", "--version"] }),
  ).rejects.toMatchObject({ error: { code: "forbidden", message: "Use the git tools for git." } });
});

it("does not pass inherited environment variables or let extras overwrite the session marker", async () => {
  const ctx = await context();
  const old = process.env.COW_TEST_SECRET;
  process.env.COW_TEST_SECRET = "isolated fixture value";
  try {
    const run = await runCommand(
      ctx,
      {
        allow: [{ program: "node" }],
        env: { COW_SESSION: "override", SUPPLIED: "available" },
      },
      {
        argv: [
          "node",
          "-e",
          "process.stdout.write(JSON.stringify([process.env.COW_TEST_SECRET, process.env.COW_SESSION, process.env.SUPPLIED]))",
        ],
      },
    );
    expect(JSON.parse(run.stdout)).toEqual([null, ctx.sessionId, "available"]);
  } finally {
    if (old === undefined) delete process.env.COW_TEST_SECRET;
    else process.env.COW_TEST_SECRET = old;
  }
});

it("confines cwd and bounds stdout/stderr tails separately", async () => {
  const ctx = await context();
  const options = { allow: [{ program: "node" }], maxOutputBytes: 4 };
  await expect(
    runCommand(ctx, options, { argv: ["node", "--version"], cwd: ".." }),
  ).rejects.toMatchObject({
    error: { code: "forbidden" },
  });
  expect(
    await runCommand(ctx, options, {
      argv: ["node", "-e", "process.stdout.write('123456'); process.stderr.write('789')"],
    }),
  ).toMatchObject({ stdout: "3456", stdoutTruncated: true, stderr: "789", stderrTruncated: false });
});

it("returns a timed-out result rather than throwing", async () => {
  const ctx = await context();
  const run = await runCommand(
    ctx,
    { allow: [{ program: "node" }] },
    {
      argv: ["node", "-e", "setInterval(() => {}, 1000)"],
      timeoutMs: 100,
    },
  );
  expect(run).toMatchObject({ timedOut: true, exitCode: null });
  expect((await ctx.tracker.stopAll(ctx.sessionId, ctx.worktree)).stopped).toBe(0);
});

it("rejects an empty session before requesting command admission", async () => {
  const ctx = await context();
  const start = vi.spyOn(ctx.tracker, "commandAdmission");
  await expect(
    runCommand(
      { ...ctx, sessionId: "" },
      { allow: [{ program: "node" }] },
      { argv: ["node", "--version"] },
    ),
  ).rejects.toMatchObject({ error: { code: "invalid_input" } });
  expect(start).not.toHaveBeenCalled();
});

it("uses the verified launch directory for an ordinary subdirectory command", async () => {
  const ctx = await context();
  const folder = path.join(ctx.worktree, "nested");
  await mkdir(folder);
  const result = await runCommand(
    ctx,
    { allow: [{ program: "node" }] },
    {
      argv: ["node", "-e", "process.stdout.write(process.cwd())"],
      cwd: "nested",
    },
  );
  expect(result.stdout).toBe(await realpath(folder));
});

it("only accepts an observed in-workspace directory or a confirmed quick exit", () => {
  const root = path.resolve("workspace");
  const sibling = path.resolve("sibling");
  expect(
    verifyLinuxChildCwd(
      root,
      () => root,
      () => false,
    ),
  ).toBe(true);
  expect(
    verifyLinuxChildCwd(
      root,
      () => sibling,
      () => true,
    ),
  ).toBe(false);
  const unavailable = () => {
    throw new Error("unavailable");
  };
  expect(verifyLinuxChildCwd(root, unavailable, () => false)).toBe(false);
  expect(verifyLinuxChildCwd(root, unavailable, () => true)).toBe(true);
});

it("keeps the observed exit status separate from the output deadline", () => {
  expect(observedCommandExit({ exitCode: 0, signalCode: null })).toEqual({
    exitCode: 0,
    signal: null,
  });
  expect(observedCommandExit({ exitCode: null, signalCode: "SIGTERM" })).toEqual({
    exitCode: null,
    signal: "SIGTERM",
  });
});
