import { isIP } from "node:net";
import { isAbsolute } from "node:path";

export interface RunnerConfig {
  root: string;
  host: string;
  port: number;
  token: string;
  commandPath?: string;
}

function invalid(name: string): never {
  throw new Error(`Invalid or missing ${name}.`);
}

export function loadRunnerConfig(env: NodeJS.ProcessEnv): RunnerConfig {
  const root = env.COW_RUNNER_ROOT ?? "/workspaces";
  if (!isAbsolute(root) || root.includes("\0")) invalid("COW_RUNNER_ROOT");

  const host = env.COW_RUNNER_HOST ?? "127.0.0.1";
  const hostname =
    /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.)*[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.?$/u;
  if (isIP(host) === 0 && (host.length > 253 || !hostname.test(host))) {
    invalid("COW_RUNNER_HOST");
  }

  const portText = env.COW_RUNNER_PORT ?? "8788";
  const port = Number(portText);
  if (!/^\d{1,5}$/u.test(portText) || port < 1 || port > 65535) invalid("COW_RUNNER_PORT");

  const token = env.COW_RUNNER_TOKEN;
  if (token === undefined || token.length < 24 || !/^[\x21-\x7e]+$/u.test(token)) {
    invalid("COW_RUNNER_TOKEN");
  }

  const commandPath = env.COW_RUNNER_COMMAND_PATH;
  if (commandPath !== undefined && (!commandPath || commandPath.includes("\0"))) {
    invalid("COW_RUNNER_COMMAND_PATH");
  }

  return { root, host, port, token, commandPath };
}
