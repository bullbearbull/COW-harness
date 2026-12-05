import type { Context, Hono } from "hono";
import { z } from "zod";
import type { ChangeMeta } from "../board.js";
import type { Engine } from "../engine.js";
import { notFound } from "../tools/errors.js";
import type { ApiEnv } from "./app.js";
import { parse, readJson } from "./input.js";

const RenameStatus = z.strictObject({ name: z.string().trim().min(1).max(250) });
const OrderStatuses = z.strictObject({ statusIds: z.array(z.string().min(1).max(250)).max(200) });

function teamContext(engine: Engine, c: Context<ApiEnv>, teamId: string) {
  const team = engine.board.getTeam(teamId);
  if (!team) throw notFound("The team");
  const personId = c.get("personId");
  engine.requireMember(team.projectId, personId);
  const meta: ChangeMeta = {
    actor: { id: personId, kind: "human" },
    trust: "principal",
    threadId: null,
  };
  return { team, meta };
}

export function registerTeamStatusRoutes(app: Hono<ApiEnv>, engine: Engine): void {
  app.patch("/api/teams/:teamId/statuses/:statusId", async (c) => {
    const { team, meta } = teamContext(engine, c, c.req.param("teamId"));
    const { name } = parse(RenameStatus, await readJson(c.req.raw));
    const status = engine.board.renameTeamStatus(team.id, c.req.param("statusId"), name, meta);
    return c.json({ status });
  });

  app.put("/api/teams/:teamId/statuses", async (c) => {
    const { team, meta } = teamContext(engine, c, c.req.param("teamId"));
    const { statusIds } = parse(OrderStatuses, await readJson(c.req.raw));
    const statuses = engine.board.reorderTeamStatuses(team.id, statusIds, meta);
    return c.json({ statuses });
  });
}
