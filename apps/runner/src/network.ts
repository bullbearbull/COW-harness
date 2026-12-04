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

/** Only explicit private literals or a single container-network DNS label. */
export function privateRunnerHost(host: string): boolean {
  const address = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const family = isIP(address);
  if (family === 6) return /^f[cd]/iu.test(address);
  if (family === 4) {
    const [first, second = -1] = address.split(".").map(Number);
    return (
      first === 10 ||
      (first === 172 && second >= 16 && second <= 31) ||
      (first === 192 && second === 168)
    );
  }
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu.test(host);
}
