import type { OutputRef } from "@cow-harness/protocol";

const VALIDATION_ORIGIN = "https://workspace.invalid";
const AMBIGUOUS_START = /^\/(?:\/|%(?:25)*(?:2f|5c))/i;

function safeLink(ref: string): { href: string; external: boolean } | undefined {
  // Refuse ambiguous forms before URL parsing can normalize them.
  if (/[\\\s\p{Cc}]/u.test(ref)) return undefined;
  try {
    if (ref.startsWith("/") && !AMBIGUOUS_START.test(ref)) {
      const resolved = new URL(ref, VALIDATION_ORIGIN);
      if (resolved.origin === VALIDATION_ORIGIN && !AMBIGUOUS_START.test(resolved.pathname))
        return { href: ref, external: false };
    } else if (/^https:\/\/[^/?#]/i.test(ref)) {
      const resolved = new URL(ref);
      if (resolved.protocol === "https:" && !resolved.username && !resolved.password)
        return { href: resolved.href, external: true };
    }
  } catch {
    // A malformed reference remains ordinary text.
  }
  return undefined;
}

export function MessageOutputs({ outputs }: { outputs?: readonly OutputRef[] }) {
  if (!outputs?.length) return null;
  return (
    <ul aria-label="Message outputs">
      {outputs.map(({ kind, ref, title }, index) => {
        const link = safeLink(ref);
        const label = title ?? ref;
        return (
          // biome-ignore lint/suspicious/noArrayIndexKey: output tuples may be identical and this list has no item state.
          <li key={`${kind}:${ref}:${index}`}>
            {link === undefined ? (
              label
            ) : link.external ? (
              <a href={link.href} target="_blank" rel="noopener noreferrer">
                {label}
              </a>
            ) : (
              <a href={link.href}>{label}</a>
            )}
          </li>
        );
      })}
    </ul>
  );
}
