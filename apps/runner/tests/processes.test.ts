import { expect, it } from "vitest";
import { ProcessTracker, runCommand } from "../src/index.js";
import { temp } from "./fixture.js";

it.runIf(process.platform === "linux")(
  "finds and stops a background child outside its original group",
  async () => {
    const { work, home } = await temp();
    const tracker = new ProcessTracker();
    const sessionId = "ses_process_fixture";
    const source = [
      "const {spawn} = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore'});",
      "console.log(child.pid); child.unref();",
    ].join(" ");
    try {
      const child = await runCommand(
        { worktree: work, home, sessionId, tracker },
        {
          allow: [{ program: "node", argsPrefix: ["-e"] }],
        },
        { argv: ["node", "-e", source] },
      );
      const pid = Number(child.stdout.trim());
      expect(await tracker.alive(sessionId, work)).toContain(pid);
      expect(
        (await tracker.stopAll(sessionId, work, { graceMs: 200 })).stopped,
      ).toBeGreaterThanOrEqual(1);
      expect(await tracker.alive(sessionId, work)).toEqual([]);
    } finally {
      await tracker.stopAll(sessionId, work, { graceMs: 200 });
    }
  },
);

it.runIf(process.platform === "linux")(
  "uses the workspace cwd if a child lacks the session marker",
  async () => {
    const { work, home } = await temp();
    const tracker = new ProcessTracker();
    const sessionId = "ses_cwd_fixture";
    const source = [
      "const {spawn} = require('node:child_process');",
      "const child = spawn(process.execPath, ['-e','setInterval(() => {}, 1000)'], {detached: true, stdio: 'ignore', env: {}});",
      "console.log(child.pid); child.unref();",
    ].join(" ");
    try {
      const child = await runCommand(
        { worktree: work, home, sessionId, tracker },
        {
          allow: [{ program: "node" }],
        },
        { argv: ["node", "-e", source] },
      );
      expect(await tracker.alive(sessionId, work)).toContain(Number(child.stdout.trim()));
    } finally {
      await tracker.stopAll(sessionId, work, { graceMs: 200 });
      expect(await tracker.alive(sessionId, work)).toEqual([]);
    }
  },
);
