import { APICallError } from "ai";
import { isReservedServerSecretEnv } from "../settings.js";

export const PROVIDER_ENV_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const RESERVED_KEY_ERROR = "apiKeyEnv must refer to a dedicated model key.";
export const INVALID_KEY_ENV_ERROR = "apiKeyEnv must be a valid environment variable name.";
export const MISSING_PROVIDER_KEY =
  "The model provider key is not configured. Set its environment variable and restart the server.";

export type CredentialEnvironment = Readonly<Record<string, string | undefined>>;

export function credentialEnvError(name: string): string | undefined {
  if (isReservedServerSecretEnv(name)) return RESERVED_KEY_ERROR;
  if (!PROVIDER_ENV_PATTERN.test(name)) return INVALID_KEY_ENV_ERROR;
  return undefined;
}

export function readModelKey(
  name: string | undefined,
  env: CredentialEnvironment,
): string | undefined {
  return name !== undefined && Object.hasOwn(env, name)
    ? env[name]?.trim() || undefined
    : undefined;
}

export function missingProviderKeyError(): APICallError {
  return new APICallError({
    message: MISSING_PROVIDER_KEY,
    url: "",
    requestBodyValues: {},
    statusCode: 401,
    isRetryable: false,
  });
}
