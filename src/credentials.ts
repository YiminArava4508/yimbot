import { readFileSync, statSync } from "node:fs";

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

export function redact(text: string, secrets: string[]): string {
  return secrets
    .filter((s) => s.length >= MIN_REDACT_LENGTH)
    .reduce((out, secret) => out.split(secret).join("***"), text);
}

export function applicable(creds: Credential[], repo: string): Credential[] {
  return creds.filter((c) => !c.repos || c.repos.includes(repo));
}
