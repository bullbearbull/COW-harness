import type { Hono } from "hono";
import { z } from "zod";
import { chooseReadRecovery, listReadRecovery } from "../db/read-recovery.js";
import type { Engine } from "../engine.js";
import { ToolFailure } from "../tools/errors.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";

const Choice = z.strictObject({
  sessionId: z.string().min(1).max(100),
  generation: z.number().int().positive(),
  checkpoint: z.number().int().nonnegative(),
  choice: z.enum(["continue", "do_not_send"]),
});
const path = "/api/projects/:projectId/read-recovery";

export function registerReadRecoveryRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  const owner = (project: string, person: string): void => {
    if (engine.board.getProject(project)?.ownerId !== person)
      throw new ToolFailure("forbidden", "Only the project's owner can access read recovery.");
  };
  app.get(path, (c) => {
    const project = c.req.param("projectId");
    owner(project, c.get("personId"));
    c.header("Cache-Control", "no-store");
    return c.json({ batches: listReadRecovery(engine, project) });
  });
  app.post(`${path}/choice`, async (c) => {
    const project = c.req.param("projectId");
    const person = c.get("personId");
    owner(project, person);
    const input = parse(Choice, await readJson(c.req.raw, { maxBytes: 1024 }));
    owner(project, person);
    c.header("Cache-Control", "no-store");
    return c.json(chooseReadRecovery(engine, project, person, input));
  });
}
