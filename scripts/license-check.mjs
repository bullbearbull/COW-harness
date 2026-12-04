// Checks dependency licenses against the allow lists in docs/design/07-stack.md.
// Runtime dependencies may only use permissive licenses; development-only
// dependencies may additionally use MPL-2.0 because they are not shipped.
import { execFileSync } from "node:child_process";
import process from "node:process";

const RUNTIME_ALLOWED = new Set([
  "MIT",
  "Apache-2.0",
  "BSD-2-Clause",
  "BSD-3-Clause",
  "ISC",
  "0BSD",
  "BlueOak-1.0.0",
  "CC0-1.0",
]);

const ALL_ALLOWED = new Set([...RUNTIME_ALLOWED, "MPL-2.0"]);

const FAILING_MARKERS = new Set(["WITH", "INVALID", "UNKNOWN", "UNLICENSED"]);

// Matches an SPDX license identifier: an identifier[+] such as MIT, GPL-2.0+,
// or a LicenseRef-, optionally prefixed by a DocumentRef-. Anything else, e.g.
// the "???" placeholder, is not a valid id. LicenseRef- must be followed by at
// least one character, and + only attaches to general identifiers, never to a
// LicenseRef-. Note that "UNLICENSED" does match this pattern; FAILING_MARKERS
// is what rejects it.
const SPDX_ID =
  /^(?:(?:DocumentRef-[A-Za-z0-9.-]+:)?LicenseRef-[A-Za-z0-9.-]+|(?!LicenseRef-|DocumentRef-)[A-Za-z0-9.-]+\+?)$/;

// Returns the names of every workspace package. pnpm reads pnpm-workspace.yaml,
// so the folders are not hardcoded. With pnpm 12.14.0, `licenses list` does not
// emit workspace packages even when workspace:* dependencies exist, so this
// skip is only a defense in case pnpm behavior changes.
function listWorkspaceNames() {
  const output = execFileSync("pnpm", ["-r", "ls", "--depth", "-1", "--json"], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(output);
  const projects = Array.isArray(parsed) ? parsed : [parsed];
  const names = new Set();

  for (const project of projects) {
    if (typeof project?.name === "string") names.add(project.name);
  }

  return names;
}

const WORKSPACE_NAMES = listWorkspaceNames();

// Returns every package entry reported by pnpm. The recursive (-r) run reports
// all workspace packages; running at the root without -r would miss their
// dependencies. The output is one JSON object keyed by license expression.
function listPackages(extraArgs) {
  const output = execFileSync("pnpm", ["-r", "licenses", "list", "--json", ...extraArgs], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const parsed = JSON.parse(output);
  const groups = Array.isArray(parsed) ? parsed : [parsed];
  const entries = [];

  for (const group of groups) {
    for (const [expression, packages] of Object.entries(group)) {
      for (const entry of packages) {
        entries.push({ name: entry.name, license: entry.license ?? expression });
      }
    }
  }

  return entries;
}

function tokenize(expression) {
  return expression.match(/\(|\)|[^\s()]+/g) ?? [];
}

// Evaluates an SPDX expression. Every operand must first look like a valid
// SPDX id; then OR passes if any operand is allowed, AND passes only if every
// operand is allowed. Unparseable expressions, including WITH, count as a
// failure.
function isAllowed(expression, allowed) {
  const tokens = tokenize(expression);
  if (tokens.length === 0) return false;

  let position = 0;

  const fail = () => {
    throw new Error("invalid license expression");
  };

  const parseAtom = () => {
    const token = tokens[position];
    if (token === undefined) fail();
    position += 1;

    if (token === "(") {
      const value = parseOr();
      if (tokens[position] !== ")") fail();
      position += 1;
      return value;
    }
    if (token === ")" || token === "AND" || token === "OR" || FAILING_MARKERS.has(token)) {
      fail();
    }
    if (!SPDX_ID.test(token)) fail();
    return allowed.has(token);
  };

  const parseAnd = () => {
    let value = parseAtom();
    for (;;) {
      const token = tokens[position];
      if (token === undefined || token === ")" || token === "OR") return value;
      if (token !== "AND") fail();
      position += 1;
      value = parseAtom() && value;
    }
  };

  const parseOr = () => {
    let value = parseAnd();
    for (;;) {
      const token = tokens[position];
      if (token === undefined || token === ")") return value;
      if (token !== "OR") fail();
      position += 1;
      value = parseAnd() || value;
    }
  };

  try {
    const value = parseOr();
    if (position !== tokens.length) return false;
    return value;
  } catch {
    return false;
  }
}

function isOwnPackage(name) {
  return WORKSPACE_NAMES.has(name);
}

function collectOffenders(entries, allowed) {
  const offenders = new Map();

  for (const item of entries) {
    if (isOwnPackage(item.name)) continue;
    if (isAllowed(item.license, allowed)) continue;
    offenders.set(item.name, item.license === "" ? "(none)" : item.license);
  }

  return offenders;
}

function countPackages(entries) {
  const names = new Set();
  for (const item of entries) {
    if (isOwnPackage(item.name)) continue;
    names.add(item.name);
  }
  return names.size;
}

function reportOffenders(title, offenders) {
  if (offenders.size === 0) return false;
  console.error(`${title}:`);
  for (const [name, license] of offenders) {
    console.error(`  ${name}: ${license}`);
  }
  return true;
}

let failed = false;

// pnpm's --prod filter does not include optionalDependencies, so the runtime
// check unions the --prod and --optional listings to cover them.
// The two listings are concatenated without deduplicating by name: pnpm groups
// entries by license, so the same package name can appear twice with different
// licenses and both entries must be checked.
const runtimePackages = [...listPackages(["--prod"]), ...listPackages(["--optional"])];
const runtimeOffenders = collectOffenders(runtimePackages, RUNTIME_ALLOWED);
failed = reportOffenders("Disallowed licenses in runtime dependencies", runtimeOffenders) || failed;

const allPackages = listPackages([]);
const allOffenders = collectOffenders(allPackages, ALL_ALLOWED);
failed =
  reportOffenders("Disallowed licenses in all dependencies (including dev)", allOffenders) ||
  failed;

if (failed) {
  process.exit(1);
}

console.log(`License check passed: ${countPackages(allPackages)} packages checked.`);
process.exit(0);
