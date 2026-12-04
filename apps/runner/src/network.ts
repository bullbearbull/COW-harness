import { isIP } from "node:net";

/** Use only IP literals; hostnames can resolve outside the local machine. */
export function isLoopbackHost(host: string): boolean {
  const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const family = isIP(address);
  if (family === 4) return address.startsWith("127.");
  return (
    family === 6 && !address.includes("%") && new URL(`http://[${address}]/`).hostname === "[::1]"
  );
}
