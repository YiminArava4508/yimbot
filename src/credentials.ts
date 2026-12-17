import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { envOr } from "./env.ts";

export type Credential = {
  name: string;
  env: string;
  check: string;
  hint: string;
  repos?: string[];
};

const REQUIRED_FIELDS = ["name", "env", "check", "hint"] as const;
const MIN_REDACT_LENGTH = 4;

export function parseManifest(raw: string): Credential[] {
  const entries: unknown = JSON.parse(raw);
  if (!Array.isArray(entries)) throw new Error("credentials manifest must be a JSON array");
  return entries.map((entry, i) => {
    const label = typeof entry?.name === "string" ? entry.name : `#${i}`;
    for (const field of REQUIRED_FIELDS) {
      if (typeof entry?.[field] !== "string" || !entry[field].trim()) {
        throw new Error(`credentials manifest entry '${label}' is missing "${field}"`);
      }
    }
    const cred: Credential = { name: entry.name, env: entry.env, check: entry.check, hint: entry.hint };
    if (Array.isArray(entry.repos)) cred.repos = entry.repos.map(String);
    return cred;
  });
}

function unquote(value: string): string {
  const quote = value[0];
  if (value.length >= 2 && (quote === '"' || quote === "'") && value.endsWith(quote)) return value.slice(1, -1);
  return value;
}

export function loadSecrets(path: string): { values: Record<string, string>; error?: string } {
  let mode: number;
  try {
    mode = statSync(path).mode;
  } catch {
    return { values: {} };
  }
  if (mode & 0o077) {
    return { values: {}, error: `${path} must be mode 0600 (run: chmod 600 ${path})` };
  }
  const values: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const trimmed = line.replace(/\r$/, "").trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq < 1) continue;
    values[trimmed.slice(0, eq).trim()] = unquote(trimmed.slice(eq + 1).trim());
  }
  return { values };
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function upsertSecret(path: string, env: string, value: string): void {
  if (!ENV_NAME.test(env)) throw new Error("invalid env var name");
  const clean = value.trim();
  if (!clean) throw new Error("value is empty");
  if (/[\r\n]/.test(clean)) throw new Error("value must not contain a newline");
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  const entry = `${env}=${clean}`;
  const isKey = (l: string) => l.trim().split("=")[0]?.trim() === env && l.includes("=");
  const at = lines.findIndex(isKey);
  const next = at < 0 ? [...lines, entry] : lines.flatMap((l, i) => (i === at ? [entry] : isKey(l) ? [] : [l]));
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${next.join("\n")}\n`, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
}

export function redact(text: string, secrets: string[]): string {
  return secrets
    .filter((s) => s.length >= MIN_REDACT_LENGTH)
    .reduce((out, secret) => out.split(secret).join("***"), text);
}

export function applicable(creds: Credential[], repo: string): Credential[] {
  return creds.filter((c) => !c.repos || c.repos.includes(repo));
}

export type CheckRunner = (
  cmd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => Promise<{ code: number | null; output: string }>;

export type PreflightFailure = { name: string; env: string; hint: string; detail: string };
export type PreflightResult = { ok: boolean; failures: PreflightFailure[]; env: Record<string, string> };

const DEFAULT_TIMEOUT_MS = 15000;
const DETAIL_LIMIT = 200;

export const defaultCheckRunner: CheckRunner = (cmd, env, timeoutMs) =>
  new Promise((resolve) => {
    const proc = spawn("bash", ["-c", cmd], { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, output });
    };
    for (const stream of [proc.stdout, proc.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        output += chunk;
      });
    }
    // Resolve at the timeout without waiting for `close`: a descendant that
    // escaped the process group keeps the pipes open and would stall the caller.
    const timer = setTimeout(() => {
      try {
        process.kill(-proc.pid!, "SIGKILL");
      } catch {
        proc.kill("SIGKILL");
      }
      proc.stdout.destroy();
      proc.stderr.destroy();
      finish(null);
    }, timeoutMs);
    proc.once("error", (err) => {
      output += String(err);
      finish(127);
    });
    proc.once("close", (code) => finish(code));
  });

export async function preflight(opts: {
  manifest: Credential[];
  repo: string;
  secretsPath: string;
  run?: CheckRunner;
  timeoutMs?: number;
}): Promise<PreflightResult> {
  const creds = applicable(opts.manifest, opts.repo);
  if (creds.length === 0) return { ok: true, failures: [], env: {} };
  const run = opts.run ?? defaultCheckRunner;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const { values, error } = loadSecrets(opts.secretsPath);
  const secrets = Object.values(values);
  const fail = (c: Credential, detail: string): PreflightFailure => ({
    name: c.name,
    env: c.env,
    hint: c.hint,
    detail: redact(detail, secrets).trim().slice(0, DETAIL_LIMIT),
  });

  const env: Record<string, string> = {};
  for (const c of creds) {
    if (values[c.env]) env[c.env] = values[c.env]!;
  }

  const failures: PreflightFailure[] = [];
  for (const c of creds) {
    if (error) {
      failures.push(fail(c, error));
      continue;
    }
    if (!values[c.env]) {
      failures.push(fail(c, `${c.env} not set in ${opts.secretsPath}`));
      continue;
    }
    const result = await run(c.check, { ...process.env, ...env }, timeoutMs);
    if (result.code === null) {
      failures.push(fail(c, `check timed out after ${Math.round(timeoutMs / 1000)}s`));
    } else if (result.code !== 0) {
      failures.push(fail(c, result.output || `check exited ${result.code}`));
    }
  }
  return { ok: failures.length === 0, failures, env };
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

export function writeSessionEnv(dir: string, name: string, env: Record<string, string>): string | null {
  const entries = Object.entries(env);
  if (entries.length === 0) return null;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, `${name.replace(/[^a-zA-Z0-9._-]/g, "_")}.env`);
  writeFileSync(path, entries.map(([key, value]) => `export ${key}=${shellQuote(value)}\n`).join(""), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function defaultSecretsPath(): string {
  return envOr("YIMBOT_SECRETS_FILE", join(homedir(), ".config/yimbot/secrets.env"));
}

export function defaultEnvDir(): string {
  return join(homedir(), ".config/yimbot/session-env");
}

export function defaultManifestPath(): string {
  return fileURLToPath(new URL("../settings/credentials.json", import.meta.url));
}

// A manifest file that does not exist declares nothing. One that exists but can
// not be read or parsed throws, so a typo or a permissions problem blocks
// launches instead of silently skipping every check.
export function loadManifestFile(path: string): Credential[] {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  return parseManifest(raw);
}

export function repoSlugFromRemote(remote: string): string {
  const m = /[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\s*$/.exec(remote.trim());
  return m ? `${m[1]}/${m[2]}` : "";
}

export function repoSlugOf(repoPath: string): string {
  try {
    return repoSlugFromRemote(execFileSync("git", ["-C", repoPath, "remote", "get-url", "origin"], { encoding: "utf8" }));
  } catch {
    return "";
  }
}

export type CredentialRow = { name: string; env: string; hint: string; set: boolean };

export function credentialRows(manifest: Credential[], repo: string, secretsPath: string): CredentialRow[] {
  const { values } = loadSecrets(secretsPath);
  return applicable(manifest, repo).map((c) => ({ name: c.name, env: c.env, hint: c.hint, set: Boolean(values[c.env]) }));
}

// Presence and store-mode problems only: no check command runs, so it is fast
// and offline-safe. Setup uses it; launches run the full preflight.
export function credentialProblems(manifest: Credential[], repo: string, secretsPath: string): PreflightFailure[] {
  const creds = applicable(manifest, repo);
  if (creds.length === 0) return [];
  const { values, error } = loadSecrets(secretsPath);
  const problems: PreflightFailure[] = [];
  for (const c of creds) {
    const detail = error ?? (values[c.env] ? "" : `${c.env} not set in ${secretsPath}`);
    if (detail) problems.push({ name: c.name, env: c.env, hint: c.hint, detail });
  }
  return problems;
}
