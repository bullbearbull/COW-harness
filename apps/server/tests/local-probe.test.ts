import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { probeLocalModels } from "../src/models/local-probe.js";
import { ModelConfig } from "../src/models/providers.js";

const MODEL = "local-test-model";
const AUTH_ENV = "LOCAL_PROBE_KEY";
const CLI = fileURLToPath(new URL("../src/models/local-probe-cli.ts", import.meta.url));
const runNode = promisify(execFile);

function config(baseURL: string, apiKeyEnv?: string) {
  return ModelConfig.parse({ adapter: "sglang", modelId: MODEL, baseURL, apiKeyEnv });
}

async function withServer<T>(
  respond: (request: IncomingMessage, response: ServerResponse) => Promise<void> | void,
  use: (baseURL: string) => Promise<T>,
): Promise<T> {
  const server = createServer((request, response) => {
    Promise.resolve(respond(request, response)).catch(() => {
      response.destroy();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    if (typeof address !== "object" || address === null) throw new Error("No loopback server.");
    return await use(`http://127.0.0.1:${address.port}/v1`);
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

async function bodyOf(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return JSON.parse(Buffer.concat(chunks).toString());
}

function send(response: ServerResponse, body: unknown, statusCode = 200): void {
  response.writeHead(statusCode, { "content-type": "application/json" }).end(JSON.stringify(body));
}

function sendListing(response: ServerResponse, modelId = MODEL): void {
  send(response, { data: [{ id: modelId }] });
}

describe("manual local model probe", () => {
  it("only lists configured local models by default without a key name", async () => {
    const requests: (string | undefined)[][] = [];
    await withServer(
      (request, response) => {
        requests.push([request.method, request.url, request.headers.authorization]);
        sendListing(response);
      },
      async (baseURL) => {
        const rows = await probeLocalModels(
          {
            local: config(baseURL),
            cloud: ModelConfig.parse({ adapter: "anthropic", modelId: "unused", baseURL }),
          },
          { env: {} },
        );
        expect(rows).toEqual([
          {
            name: "local",
            adapter: "sglang",
            modelId: MODEL,
            server: { status: "responded", httpStatus: 200 },
            model: { status: "listed" },
            tools: { status: "not_run" },
            json: { status: "not_run" },
          },
        ]);
      },
    );
    expect(requests).toEqual([["GET", "/v1/models", undefined]]);
  });

  it.each([undefined, "", "  \n"])(
    "does not contact a local model with an unavailable named key %j",
    async (key) => {
      const requests: string[] = [];
      await withServer(
        (request, response) => {
          requests.push(request.method ?? "");
          sendListing(response);
        },
        async (baseURL) => {
          const rows = await probeLocalModels(
            { local: config(baseURL, AUTH_ENV) },
            {
              env: { [AUTH_ENV]: key },
              capabilities: true,
            },
          );
          expect(rows).toMatchObject([
            {
              server: { status: "missing_api_key" },
              model: { status: "not_run" },
              tools: { status: "not_run" },
              json: { status: "not_run" },
            },
          ]);
        },
      );
      expect(requests).toEqual([]);
    },
  );

  it("when requested, makes one tiny tool and one JSON-schema call with the optional loopback key", async () => {
    const credential = randomUUID();
    const requests: {
      method?: string;
      url?: string;
      keyed: boolean;
      body?: Record<string, unknown>;
    }[] = [];
    await withServer(
      async (request, response) => {
        const keyed = request.headers.authorization === `Bearer ${credential}`;
        if (request.method === "GET") {
          requests.push({ method: request.method, url: request.url, keyed });
          sendListing(response);
          return;
        }
        const body = await bodyOf(request);
        requests.push({ method: request.method, url: request.url, keyed, body });
        const toolCalls = [
          {
            type: "function",
            function: { name: "cow_probe", arguments: '{"ok":true}' },
          },
        ];
        send(response, {
          choices: [
            body.tools === undefined
              ? { message: { content: '{"ok":true}' }, finish_reason: "stop" }
              : { message: { tool_calls: toolCalls }, finish_reason: "tool_calls" },
          ],
        });
      },
      async (baseURL) => {
        const rows = await probeLocalModels(
          { [`local-${credential}`]: config(baseURL, AUTH_ENV) },
          {
            env: {
              [AUTH_ENV]: credential,
              COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ [AUTH_ENV]: [new URL(baseURL).origin] }),
            },
            capabilities: true,
          },
        );
        expect(rows).toMatchObject([
          {
            name: "[redacted]",
            tools: { status: "supported" },
            json: { status: "supported" },
          },
        ]);
        expect(JSON.stringify(rows)).not.toContain(credential);
      },
    );

    expect(requests).toMatchObject([
      { method: "GET", url: "/v1/models", keyed: true },
      {
        method: "POST",
        url: "/v1/chat/completions",
        keyed: true,
        body: {
          model: MODEL,
          max_tokens: 32,
          stream: false,
          tools: [expect.anything()],
        },
      },
      {
        method: "POST",
        url: "/v1/chat/completions",
        keyed: true,
        body: {
          model: MODEL,
          max_tokens: 32,
          stream: false,
          response_format: { type: "json_schema" },
        },
      },
    ]);
    expect(requests).toHaveLength(3);
  });

  it("does not request completions for a model absent from the list", async () => {
    const requests: string[] = [];
    await withServer(
      (request, response) => {
        requests.push(request.method ?? "");
        sendListing(response, "different-id");
      },
      async (baseURL) => {
        await expect(
          probeLocalModels({ local: config(baseURL) }, { capabilities: true }),
        ).resolves.toMatchObject([
          {
            model: { status: "not_listed" },
            tools: { status: "not_run" },
            json: { status: "not_run" },
          },
        ]);
      },
    );
    expect(requests).toEqual(["GET"]);
  });

  it("reports status codes without returning an upstream error response body", async () => {
    const credential = randomUUID();
    await withServer(
      (_request, response) => send(response, { error: `Fixture failure: ${credential}` }, 401),
      async (baseURL) => {
        const rows = await probeLocalModels(
          { local: config(baseURL, AUTH_ENV) },
          {
            env: {
              [AUTH_ENV]: credential,
              COW_PROVIDER_KEY_ORIGINS: JSON.stringify({ [AUTH_ENV]: [new URL(baseURL).origin] }),
            },
            capabilities: true,
          },
        );
        expect(rows).toMatchObject([
          {
            server: { status: "responded", httpStatus: 401 },
            model: { status: "failed", reason: "http_error" },
            tools: { status: "not_run" },
          },
        ]);
        expect(JSON.stringify(rows)).not.toContain(credential);
        expect(JSON.stringify(rows)).not.toContain("Fixture failure");
      },
    );
  });

  it("reports a redirect without following it", async () => {
    const paths: (string | undefined)[] = [];
    await withServer(
      (request, response) => {
        paths.push(request.url);
        response.writeHead(302, { Location: "/different-endpoint" }).end();
      },
      async (baseURL) => {
        await expect(probeLocalModels({ local: config(baseURL) })).resolves.toMatchObject([
          {
            server: { status: "responded", httpStatus: 302 },
            model: { status: "failed", reason: "http_error" },
          },
        ]);
      },
    );
    expect(paths).toEqual(["/v1/models"]);
  });

  it("distinguishes invalid payloads from missing models", async () => {
    await withServer(
      (_request, response) => send(response, { data: [42] }),
      async (baseURL) => {
        await expect(probeLocalModels({ local: config(baseURL) })).resolves.toMatchObject([
          {
            server: { status: "responded", httpStatus: 200 },
            model: { status: "failed", reason: "invalid_response" },
          },
        ]);
      },
    );
  });

  it("does not claim capability from arbitrary output or truncated replies", async () => {
    await withServer(
      async (request, response) => {
        if (request.method === "GET") {
          sendListing(response);
          return;
        }
        const body = await bodyOf(request);
        send(response, {
          choices: [
            body.tools === undefined
              ? { message: { content: '{"ok":true}' }, finish_reason: "length" }
              : { message: { content: "I can call tools." }, finish_reason: "stop" },
          ],
        });
      },
      async (baseURL) => {
        await expect(
          probeLocalModels({ local: config(baseURL) }, { capabilities: true }),
        ).resolves.toMatchObject([
          {
            model: { status: "listed" },
            tools: { status: "not_observed" },
            json: { status: "not_observed" },
          },
        ]);
      },
    );
  });

  it("bounds response bodies even without Content-Length", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":[');
        response.end(" ".repeat(512));
      },
      async (baseURL) => {
        await expect(
          probeLocalModels({ local: config(baseURL) }, { responseLimitBytes: 128 }),
        ).resolves.toMatchObject([
          {
            server: { status: "responded", httpStatus: 200 },
            model: { status: "failed", reason: "body_too_large" },
          },
        ]);
      },
    );
  });

  it("also bounds the wait after headers and the first body bytes", async () => {
    await withServer(
      (_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.write('{"data":[');
      },
      async (baseURL) => {
        await expect(
          probeLocalModels({ local: config(baseURL) }, { timeoutMs: 250 }),
        ).resolves.toMatchObject([
          {
            server: { status: "responded", httpStatus: 200 },
            model: { status: "failed", reason: "timeout" },
          },
        ]);
      },
    );
  });

  it("declines plaintext private-network credentials before trying to connect", async () => {
    const baseURL = "http://192.168.1.10:30000/v1";
    const rows = await probeLocalModels(
      { local: config(baseURL, AUTH_ENV) },
      {
        env: { [AUTH_ENV]: randomUUID() },
        capabilities: true,
      },
    );
    expect(rows).toMatchObject([
      {
        server: { status: "key_transport" },
        model: { status: "not_run" },
        tools: { status: "not_run" },
        json: { status: "not_run" },
      },
    ]);
  });

  // This integration test starts two separate Node/tsx processes against a loopback server.
  it("prints sanitized JSON and a human-readable table with the standalone command", async () => {
    await withServer(
      (_request, response) => sendListing(response),
      async (baseURL) => {
        const env = { COW_MODELS: JSON.stringify({ local: config(baseURL) }) };
        const options = { env, timeout: 5000 };
        const json = await runNode(process.execPath, ["--import", "tsx", CLI, "--json"], options);
        expect(json.stderr).toBe("");
        expect(JSON.parse(json.stdout)).toMatchObject([
          { name: "local", model: { status: "listed" } },
        ]);
        const table = await runNode(process.execPath, ["--import", "tsx", CLI], options);
        expect(table.stderr).toBe("");
        expect(table.stdout).toContain("listed");
        expect(table.stdout).toContain(MODEL);
      },
    );
  }, 15_000);

  it("prints approved results as well as a sanitized denied row through the CLI", async () => {
    const credential = randomUUID();
    await withServer(
      (_request, response) => sendListing(response),
      async (baseURL) => {
        const env = {
          [AUTH_ENV]: credential,
          COW_MODELS: JSON.stringify({
            local: config(baseURL),
            blocked: config("https://unapproved.example.test/v1", AUTH_ENV),
          }),
        };
        for (const args of [["--json"], []]) {
          const outcome = await runNode(process.execPath, ["--import", "tsx", CLI, ...args], {
            env,
            timeout: 5000,
          }).catch((error: unknown) => error);
          expect(outcome).toMatchObject({ code: 1, stderr: "" });
          if (
            !(outcome instanceof Error) ||
            !("stdout" in outcome) ||
            typeof outcome.stdout !== "string"
          )
            throw new Error("Missing rejected CLI stdout.");
          expect(outcome.stdout).not.toContain(credential);
          expect(outcome.stdout).not.toContain("unapproved.example.test");
          if (args.length) {
            expect(JSON.parse(outcome.stdout)).toMatchObject([
              { name: "local", model: { status: "listed" } },
              { name: "blocked", server: { status: "key_origin", reason: "untrusted_origin" } },
            ]);
          } else {
            expect(outcome.stdout).toContain("listed");
            expect(outcome.stdout).toContain("key_origin untrusted_origin");
          }
        }
      },
    );
  }, 15_000);

  it("rejects inline keys without repeating the configuration", async () => {
    const credential = randomUUID();
    const env = {
      COW_MODELS: JSON.stringify({
        local: {
          adapter: "sglang",
          modelId: MODEL,
          apiKey: credential,
        },
      }),
    };
    const error = await runNode(process.execPath, ["--import", "tsx", CLI, "--json"], {
      env,
      timeout: 5000,
    }).catch((error: unknown) => error);
    expect(error).toMatchObject({
      code: 2,
      stderr: "COW_MODELS must contain valid model configurations and no inline keys.\n",
    });
    expect(JSON.stringify(error)).not.toContain(credential);
  });
});
