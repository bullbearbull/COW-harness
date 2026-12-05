import { BlockList, isIP } from "node:net";
import {
  ADAPTERS,
  KEY_TRANSPORT_ERROR,
  type ProviderAdapter,
  permitsProviderKey,
  providerBaseURL,
} from "./adapters.js";
import {
  type CredentialEnvironment,
  credentialEnvError,
  PROVIDER_ENV_PATTERN,
} from "./credentials.js";

export const CREDENTIAL_ORIGINS_ENV = "COW_PROVIDER_KEY_ORIGINS";

export type CredentialOriginErrorCode =
  | "invalid_allowlist"
  | "private_destination"
  | "untrusted_origin"
  | "insecure_transport"
  | "reserved_credential";

type InvalidAllowlistEntry = {
  property: number;
  reason:
    | "invalid variable name"
    | "reserved variable name"
    | "expected an array"
    | "expected an HTTP(S) origin";
};

export class CredentialOriginError extends Error {
  override name = "CredentialOriginError";
  constructor(
    readonly code: CredentialOriginErrorCode,
    invalidEntry?: InvalidAllowlistEntry,
  ) {
    const messages = {
      invalid_allowlist: `${invalidEntry === undefined ? "" : `Invalid ${CREDENTIAL_ORIGINS_ENV} property #${invalidEntry.property} (${invalidEntry.reason}). `}Set ${CREDENTIAL_ORIGINS_ENV} to a JSON object mapping dedicated key environment variable names to arrays of HTTP(S) origins only (scheme, host and port; no paths or key values).`,
      private_destination:
        "Private model destinations require an explicitly local adapter with a dedicated local key. Use the provider’s public API address for remote provider keys.",
      untrusted_origin: `Use the provider’s default API origin or explicitly approve the destination origin for this credential in ${CREDENTIAL_ORIGINS_ENV}, then restart the server.`,
      insecure_transport: KEY_TRANSPORT_ERROR,
      reserved_credential:
        "Subscription credentials are reserved for their fixed plan preset. Configure a dedicated key for this model.",
    };
    super(messages[code]);
  }
}

const nonPublic = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["224.0.0.0", 3],
] as const)
  nonPublic.addSubnet(address, prefix, "ipv4");

const globalIPv6 = new BlockList();
globalIPv6.addSubnet("2000::", 3, "ipv6");
const specialIPv6 = new BlockList();
for (const [address, prefix] of [
  ["2001::", 23],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  specialIPv6.addSubnet(address, prefix, "ipv6");

function isPrivateDestination(base: URL): boolean {
  // WHATWG URL has already normalized alternate IPv4 representations and IPv6 literals.
  const host = base.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const version = isIP(host);
  if (version === 4) return nonPublic.check(host, "ipv4");
  if (version === 6) return !globalIPv6.check(host, "ipv6") || specialIPv6.check(host, "ipv6");
  return !host.includes(".") || /\.(localhost|local|internal|lan|home\.arpa)$/.test(host);
}

type CredentialOrigins = ReadonlyMap<string, ReadonlySet<string>>;

export function readCredentialOrigins(env: CredentialEnvironment): CredentialOrigins {
  const raw = env[CREDENTIAL_ORIGINS_ENV]?.trim();
  const result = new Map<string, ReadonlySet<string>>();
  if (!raw) return result;
  const invalid = (entry?: InvalidAllowlistEntry) =>
    new CredentialOriginError("invalid_allowlist", entry);
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalid();
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw invalid();
  for (const [index, [name, entries]] of Object.entries(parsed).entries()) {
    // Never echo the property name: even a valid variable name may be a pasted key.
    const property = index + 1;
    if (!PROVIDER_ENV_PATTERN.test(name))
      throw invalid({ property, reason: "invalid variable name" });
    if (credentialEnvError(name) !== undefined)
      throw invalid({ property, reason: "reserved variable name" });
    if (!Array.isArray(entries)) throw invalid({ property, reason: "expected an array" });
    const origins = new Set<string>();
    for (const entry of entries) {
      if (
        typeof entry !== "string" ||
        !/^https?:\/\/[^/\\?#@*\s]+\/?$/i.test(entry) ||
        entry !== entry.trim()
      )
        throw invalid({ property, reason: "expected an HTTP(S) origin" });
      const url = providerBaseURL(entry);
      if (url === undefined || url.pathname !== "/")
        throw invalid({ property, reason: "expected an HTTP(S) origin" });
      origins.add(url.origin);
    }
    result.set(name, origins);
  }
  return result;
}

/** Bind well-known credentials independently of the effective adapter or config. */
function presetsForKey(keyEnv: string): ProviderAdapter[] {
  if (!PROVIDER_ENV_PATTERN.test(keyEnv)) return [];
  return Object.values(ADAPTERS).filter(
    ({ apiKeyEnv }) => apiKeyEnv?.toUpperCase() === keyEnv.toUpperCase(),
  );
}

export function requireCredentialOrigin(
  destination: URL,
  adapter: ProviderAdapter,
  local: boolean,
  keyEnv: string | undefined,
  approved: CredentialOrigins,
): void {
  if (!permitsProviderKey(destination)) throw new CredentialOriginError("insecure_transport");
  const presets = keyEnv === undefined ? [] : presetsForKey(keyEnv);
  if (presets.some(({ plan }) => plan !== undefined && plan.id !== adapter.plan?.id))
    throw new CredentialOriginError("reserved_credential");
  if (isPrivateDestination(destination) && (!local || presets.length > 0))
    throw new CredentialOriginError("private_destination");
  // Discovery's explicit in-memory credential is not a server environment credential.
  if (keyEnv === undefined) return;
  const implicit = presets.length > 0 ? presets : [adapter];
  if (
    implicit.some(
      ({ defaultBaseURL }) => providerBaseURL(defaultBaseURL)?.origin === destination.origin,
    )
  )
    return;
  if (
    presets.some(({ plan }) => plan !== undefined) ||
    !approved.get(keyEnv)?.has(destination.origin)
  )
    throw new CredentialOriginError("untrusted_origin");
}
