// Lists how far each port lags the reference implementation: reference commits made after the
// port's `synced` commit in spec/ports.json, and criteria the port does not run yet.
// `--out=<dir>` writes <language>.md (an issue body) and <language>.json per port.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { audience, readCriteria } from "./criteria.ts";
import type { Criterion } from "./criteria.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

type Commit = { readonly sha: string; readonly subject: string };

type Port = { readonly language: string; readonly paths: readonly string[]; readonly synced: string };

type Ports = {
  readonly reference: { readonly language: string; readonly paths: readonly string[] };
  readonly ports: readonly Port[];
};

type Drift = {
  readonly language: string;
  readonly title: string;
  readonly fingerprint: string;
  readonly clean: boolean;
  readonly synced: string;
  readonly referencePaths: readonly string[];
  readonly portPaths: readonly string[];
  readonly commits: readonly Commit[];
  readonly deferred: readonly string[];
};

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const stringArray = (value: unknown, where: string): readonly string[] => {
  if (!Array.isArray(value) || value.length === 0 || value.some((item) => typeof item !== "string" || item.length === 0)) {
    throw new Error(`${where} must be a non-empty string array`);
  }
  return value.filter((item): item is string => typeof item === "string");
};

const readJson = async (file: string): Promise<unknown> => {
  const parsed: unknown = JSON.parse(await readFile(path.join(root, file), "utf8"));
  return parsed;
};

const portsFrom = (value: unknown): Ports => {
  if (!isRecord(value) || !isRecord(value["reference"]) || !isRecord(value["ports"])) {
    throw new Error("spec/ports.json needs `reference` and `ports` objects");
  }
  const language = value["reference"]["language"];
  if (typeof language !== "string") throw new Error("reference.language must be a string");
  const ports = Object.entries(value["ports"]).map(([name, entry]): Port => {
    if (!isRecord(entry) || typeof entry["synced"] !== "string" || !/^[0-9a-f]{40}$/.test(entry["synced"])) {
      throw new Error(`ports.${name}.synced must be a full commit sha`);
    }
    return { language: name, paths: stringArray(entry["paths"], `ports.${name}.paths`), synced: entry["synced"] };
  });
  return { reference: { language, paths: stringArray(value["reference"]["paths"], "reference.paths") }, ports };
};

const git = (args: readonly string[]): string => execFileSync("git", args, { cwd: root, encoding: "utf8" });

const isAncestor = (sha: string): boolean => {
  try {
    git(["merge-base", "--is-ancestor", sha, "HEAD"]);
    return true;
  } catch {
    return false;
  }
};

const commitsSince = (synced: string, paths: readonly string[]): readonly Commit[] =>
  git(["log", "--reverse", "--no-merges", "--format=%H%x09%s", `${synced}..HEAD`, "--", ...paths])
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => {
      const tab = line.indexOf("\t");
      return { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
    });

const repoUrl = (): string | undefined => {
  const server = process.env["GITHUB_SERVER_URL"];
  const repository = process.env["GITHUB_REPOSITORY"];
  return server !== undefined && repository !== undefined ? `${server}/${repository}` : undefined;
};

const commitLink = (sha: string): string => {
  const url = repoUrl();
  return url === undefined ? `\`${sha.slice(0, 7)}\`` : `[\`${sha.slice(0, 7)}\`](${url}/commit/${sha})`;
};

const criterionLink = (id: string): string => {
  const url = repoUrl();
  return url === undefined ? id : `[${id}](${url}/blob/main/spec/CRITERIA.md#${id.toLowerCase()})`;
};

const driftOf = (port: Port, reference: Ports["reference"], criteria: readonly Criterion[]): Drift => {
  if (!isAncestor(port.synced)) throw new Error(`ports.${port.language}.synced ${port.synced} is not an ancestor of HEAD`);
  const commits = commitsSince(port.synced, reference.paths);
  const deferred = criteria
    .filter((criterion) => {
      const who = audience(criterion.tag);
      return who !== "all" && !who.includes(port.language);
    })
    .map((criterion) => criterion.id);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify([port.synced, commits.map((commit) => commit.sha), deferred]))
    .digest("hex")
    .slice(0, 16);
  return {
    language: port.language,
    title: `Port drift: ${port.language}`,
    fingerprint,
    clean: commits.length === 0 && deferred.length === 0,
    synced: port.synced,
    referencePaths: reference.paths,
    portPaths: port.paths,
    commits,
    deferred,
  };
};

const issueBody = (drift: Drift, criteria: readonly Criterion[]): string => {
  const lines = [
    `<!-- port-drift:${drift.language} fingerprint:${drift.fingerprint} -->`,
    `The ${drift.language} port (${drift.portPaths.map((item) => `\`${item}\``).join(", ")}) lags the reference implementation (${drift.referencePaths.map((item) => `\`${item}\``).join(", ")}).`,
    "",
    "The Port drift workflow rewrites this issue, so ticked boxes are not kept. Items go away when `spec/ports.json` or `spec/CRITERIA.md` changes.",
    "",
    "## Reference commits not ported yet",
    "",
  ];
  if (drift.commits.length === 0) {
    lines.push(`None. The port is synced with ${commitLink(drift.synced)}.`);
  } else {
    lines.push(`Synced with ${commitLink(drift.synced)}. Port these or confirm that no port change is needed, then set \`ports.${drift.language}.synced\` in \`spec/ports.json\` to the last commit reviewed.`, "");
    for (const commit of drift.commits) lines.push(`- [ ] ${commitLink(commit.sha)} ${commit.subject}`);
  }
  lines.push("", "## Criteria the port does not run yet", "");
  if (drift.deferred.length === 0) {
    lines.push("None.");
  } else {
    lines.push(`These are not \`core\` in \`spec/CRITERIA.md\`, so the conformance matrix skips them for ${drift.language}. Move a criterion to \`core\` once the port passes its cases.`, "");
    for (const id of drift.deferred) {
      const summary = criteria.find((criterion) => criterion.id === id)?.summary ?? "";
      lines.push(`- [ ] ${criterionLink(id)} ${summary}`.trimEnd());
    }
  }
  return `${lines.join("\n")}\n`;
};

const main = async (): Promise<void> => {
  const config = portsFrom(await readJson("spec/ports.json"));
  const drivers = await readJson("spec/drivers.json");
  if (!isRecord(drivers)) throw new Error("spec/drivers.json must be an object");
  const configured = new Set([config.reference.language, ...config.ports.map((port) => port.language)]);
  const missing = Object.keys(drivers).filter((language) => !configured.has(language));
  if (missing.length > 0) throw new Error(`spec/ports.json has no entry for ${missing.join(", ")}`);

  const criteria = await readCriteria(path.join(root, "spec/CRITERIA.md"));
  const out = process.argv.find((arg) => arg.startsWith("--out="))?.slice("--out=".length);
  if (out !== undefined) await mkdir(out, { recursive: true });
  for (const port of config.ports) {
    const drift = driftOf(port, config.reference, criteria);
    const body = issueBody(drift, criteria);
    process.stderr.write(`${drift.language}: ${drift.commits.length} unported commits, ${drift.deferred.length} deferred criteria, fingerprint ${drift.fingerprint}\n`);
    if (out === undefined) {
      process.stdout.write(body);
      continue;
    }
    await writeFile(path.join(out, `${drift.language}.md`), body);
    await writeFile(path.join(out, `${drift.language}.json`), `${JSON.stringify(drift, null, 2)}\n`);
  }
};

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
