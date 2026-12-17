import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  applicable,
  type CheckRunner,
  credentialProblems,
  credentialRows,
  type Credential,
  defaultCheckRunner,
  defaultManifestPath,
  loadManifestFile,
  loadSecrets,
  parseManifest,
  preflight,
  redact,
  repoSlugFromRemote,
  upsertSecret,
  writeSessionEnv,
} from "./credentials.ts";

function storeFile(content: string, mode: number): string {
  const dir = mkdtempSync(join(tmpdir(), "creds-"));
  const path = join(dir, "secrets.env");
  writeFileSync(path, content);
  chmodSync(path, mode);
  return path;
}

test("parseManifest returns the declared entries", () => {
  const raw = JSON.stringify([{ name: "atlas", env: "ATLAS_TOKEN", check: "atlas whoami", hint: "add a token" }]);
  assert.deepEqual(parseManifest(raw), [
    { name: "atlas", env: "ATLAS_TOKEN", check: "atlas whoami", hint: "add a token" },
  ]);
});

test("parseManifest rejects an entry missing check and names it", () => {
  const raw = JSON.stringify([{ name: "atlas", env: "ATLAS_TOKEN", hint: "h" }]);
  assert.throws(() => parseManifest(raw), /atlas/);
});

test("loadSecrets parses values with =, quotes, padding and CRLF", () => {
  const path = storeFile('A=b=c\r\nB="x y"\nC= padded \n# comment\n\n', 0o600);
  assert.deepEqual(loadSecrets(path), { values: { A: "b=c", B: "x y", C: "padded" } });
});

test("loadSecrets refuses a file looser than 0600", () => {
  const path = storeFile("A=1\n", 0o644);
  const result = loadSecrets(path);
  assert.match(result.error ?? "", /0600/);
  assert.deepEqual(result.values, {});
});

test("loadSecrets treats a missing file as empty without an error", () => {
  assert.deepEqual(loadSecrets(join(tmpdir(), "creds-does-not-exist", "secrets.env")), { values: {} });
});

test("redact masks secrets and ignores ones shorter than 4 chars", () => {
  assert.equal(redact("tok_abc failed", ["tok_abc"]), "*** failed");
  assert.equal(redact("ab failed", ["ab"]), "ab failed");
});

test("applicable keeps unscoped entries and entries scoped to the repo", () => {
  const mk = (name: string, repos?: string[]): Credential => ({ name, env: name, check: "true", hint: "h", repos });
  const list = [mk("open"), mk("mine", ["acme/api"]), mk("other", ["acme/web"])];
  assert.deepEqual(
    applicable(list, "acme/api").map((c) => c.name),
    ["open", "mine"],
  );
});

const atlas: Credential = { name: "atlas", env: "ATLAS_TOKEN", check: "atlas whoami", hint: "add ATLAS_TOKEN" };

function fakeRun(code: number | null, output = ""): CheckRunner & { calls: { cmd: string; env: NodeJS.ProcessEnv; timeoutMs: number }[] } {
  const calls: { cmd: string; env: NodeJS.ProcessEnv; timeoutMs: number }[] = [];
  const run = (async (cmd, env, timeoutMs) => {
    calls.push({ cmd, env, timeoutMs });
    return { code, output };
  }) as CheckRunner & { calls: typeof calls };
  run.calls = calls;
  return run;
}

test("preflight passes and returns only the declared vars", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\nOTHER=zzzz\n", 0o600);
  const run = fakeRun(0);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run });
  assert.equal(result.ok, true);
  assert.deepEqual(result.env, { ATLAS_TOKEN: "tok_abcdef" });
  assert.equal(run.calls[0]!.cmd, "atlas whoami");
  assert.equal(run.calls[0]!.env.ATLAS_TOKEN, "tok_abcdef");
});

test("preflight uses a 15s timeout by default", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o600);
  const run = fakeRun(0);
  await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run });
  assert.equal(run.calls[0]!.timeoutMs, 15000);
});

test("preflight fails with the hint and trimmed detail when a check exits non-zero", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o600);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run: fakeRun(1, "x".repeat(500)) });
  assert.equal(result.ok, false);
  assert.equal(result.failures[0]!.name, "atlas");
  assert.equal(result.failures[0]!.hint, "add ATLAS_TOKEN");
  assert.equal(result.failures[0]!.detail.length, 200);
});

test("preflight fails a missing value without running its check", async () => {
  const secretsPath = storeFile("OTHER=zzzz\n", 0o600);
  const run = fakeRun(0);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]!.detail, /not set in /);
  assert.equal(run.calls.length, 0);
});

test("preflight redacts a secret echoed by the check", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o600);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run: fakeRun(1, "bad token tok_abcdef") });
  assert.equal(result.failures[0]!.detail, "bad token ***");
});

test("preflight fails every applicable credential when the store mode is loose", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o644);
  const run = fakeRun(0);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]!.detail, /0600/);
  assert.equal(run.calls.length, 0);
});

test("preflight with an empty manifest passes", async () => {
  const result = await preflight({ manifest: [], repo: "acme/api", secretsPath: "/nonexistent/secrets.env", run: fakeRun(1) });
  assert.deepEqual(result, { ok: true, failures: [], env: {} });
});

test("preflight counts a timed-out check (code null) as a failure", async () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o600);
  const result = await preflight({ manifest: [atlas], repo: "acme/api", secretsPath, run: fakeRun(null) });
  assert.equal(result.ok, false);
  assert.match(result.failures[0]!.detail, /timed out/);
});

test("defaultCheckRunner kills a hanging command at the timeout", async () => {
  const result = await defaultCheckRunner("sleep 5", {}, 100);
  assert.equal(result.code, null);
});

test("defaultCheckRunner returns the exit code and combined output", async () => {
  const result = await defaultCheckRunner("echo out; echo err 1>&2; exit 3", process.env, 5000);
  assert.equal(result.code, 3);
  assert.match(result.output, /out/);
  assert.match(result.output, /err/);
});

test("writeSessionEnv writes a 0600 file whose values round-trip through bash", () => {
  const dir = mkdtempSync(join(tmpdir(), "creds-env-"));
  const path = writeSessionEnv(dir, "eng-1", { TOKEN: "it's a \"tok\" $HOME" });
  assert.ok(path);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const out = execFileSync("bash", ["-c", `. '${path}'; printf %s "$TOKEN"`], { encoding: "utf8" });
  assert.equal(out, "it's a \"tok\" $HOME");
});

test("writeSessionEnv returns null for an empty env", () => {
  assert.equal(writeSessionEnv(mkdtempSync(join(tmpdir(), "creds-env-")), "eng-1", {}), null);
});

test("repoSlugFromRemote parses ssh and https remotes and rejects junk", () => {
  assert.equal(repoSlugFromRemote("git@github.com:acme/api.git"), "acme/api");
  assert.equal(repoSlugFromRemote("https://github.com/acme/api"), "acme/api");
  assert.equal(repoSlugFromRemote("https://github.com/acme/api.git\n"), "acme/api");
  assert.equal(repoSlugFromRemote("not a remote"), "");
});

test("credentialProblems is empty when every declared value is present", () => {
  const secretsPath = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o600);
  assert.deepEqual(credentialProblems([atlas], "acme/api", secretsPath), []);
});

test("credentialProblems names a missing value with its hint", () => {
  const secretsPath = storeFile("OTHER=zzzz\n", 0o600);
  const problems = credentialProblems([atlas], "acme/api", secretsPath);
  assert.equal(problems[0]!.name, "atlas");
  assert.equal(problems[0]!.hint, "add ATLAS_TOKEN");
});

test("credentialProblems reports a loose store and an empty manifest is clean", () => {
  const loose = storeFile("ATLAS_TOKEN=tok_abcdef\n", 0o644);
  assert.match(credentialProblems([atlas], "acme/api", loose)[0]!.detail, /0600/);
  assert.deepEqual(credentialProblems([], "acme/api", loose), []);
});

test("defaultCheckRunner resolves at the timeout even when a child escapes the process group", async () => {
  const started = Date.now();
  const result = await defaultCheckRunner("setsid sleep 4 & sleep 30", process.env, 200);
  assert.equal(result.code, null);
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started}ms`);
});

test("loadManifestFile returns [] only when the file is missing", () => {
  assert.deepEqual(loadManifestFile(join(tmpdir(), "creds-nope", "credentials.json")), []);
  assert.throws(() => loadManifestFile(mkdtempSync(join(tmpdir(), "creds-dir-"))));
});

test("the shipped manifest resolves to a real file and keeps atlas login out of the user's home", () => {
  assert.ok(existsSync(defaultManifestPath()));
  const atlas = loadManifestFile(defaultManifestPath()).find((c) => c.name === "atlas");
  assert.ok(atlas);
  assert.match(atlas.check, /mktemp/);
  assert.match(atlas.check, /HOME="\$[a-z_]+"/);
});

test("upsertSecret creates the store and its directory at 0600", () => {
  const dir = mkdtempSync(join(tmpdir(), "creds-"));
  const path = join(dir, "nested", "secrets.env");
  upsertSecret(path, "ATLAS_TOKEN", "tok-123");
  assert.equal(readFileSync(path, "utf8"), "ATLAS_TOKEN=tok-123\n");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, "nested")).mode & 0o777, 0o700);
});

test("upsertSecret replaces an existing key and keeps other lines", () => {
  const path = storeFile("# mine\nOTHER=keep\nATLAS_TOKEN=old\n", 0o600);
  upsertSecret(path, "ATLAS_TOKEN", "new-value");
  assert.equal(readFileSync(path, "utf8"), "# mine\nOTHER=keep\nATLAS_TOKEN=new-value\n");
});

test("upsertSecret appends a new key after a file with no trailing newline", () => {
  const path = storeFile("OTHER=keep", 0o600);
  upsertSecret(path, "ATLAS_TOKEN", "tok-123");
  assert.deepEqual(loadSecrets(path).values, { OTHER: "keep", ATLAS_TOKEN: "tok-123" });
});

test("upsertSecret tightens a looser store to 0600", () => {
  const path = storeFile("OTHER=keep\n", 0o644);
  upsertSecret(path, "ATLAS_TOKEN", "tok-123");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(loadSecrets(path).error, undefined);
});

test("upsertSecret trims the value and rejects empty, multiline and bad names", () => {
  const path = storeFile("", 0o600);
  upsertSecret(path, "ATLAS_TOKEN", "  tok-123  ");
  assert.equal(loadSecrets(path).values.ATLAS_TOKEN, "tok-123");
  assert.throws(() => upsertSecret(path, "ATLAS_TOKEN", "   "), /empty/);
  assert.throws(() => upsertSecret(path, "ATLAS_TOKEN", "a\nB=c"), /newline/);
  assert.throws(() => upsertSecret(path, "bad name", "x"), /name/);
});

test("upsertSecret never puts the value in an error message", () => {
  const path = storeFile("", 0o600);
  try {
    upsertSecret(path, "bad name", "s3cret-value");
    assert.fail("expected a throw");
  } catch (err) {
    assert.doesNotMatch(String(err), /s3cret-value/);
  }
});

test("credentialRows lists applicable entries with whether a value is stored", () => {
  const manifest: Credential[] = [
    { name: "atlas", env: "ATLAS_TOKEN", check: "true", hint: "h1" },
    { name: "posthog", env: "POSTHOG_KEY", check: "true", hint: "h2" },
    { name: "other", env: "OTHER_TOKEN", check: "true", hint: "h3", repos: ["a/b"] },
  ];
  const path = storeFile("ATLAS_TOKEN=tok\n", 0o600);
  assert.deepEqual(credentialRows(manifest, "c/d", path), [
    { name: "atlas", env: "ATLAS_TOKEN", hint: "h1", set: true },
    { name: "posthog", env: "POSTHOG_KEY", hint: "h2", set: false },
  ]);
});

test("credentialRows reports nothing set when the store is looser than 0600", () => {
  const manifest: Credential[] = [{ name: "atlas", env: "ATLAS_TOKEN", check: "true", hint: "h" }];
  const path = storeFile("ATLAS_TOKEN=tok\n", 0o644);
  assert.equal(credentialRows(manifest, "c/d", path)[0].set, false);
});

test("upsertSecret strips one pair of wrapping quotes so the value reads back as pasted", () => {
  const path = storeFile("", 0o600);
  upsertSecret(path, "ATLAS_TOKEN", '"tok-123"');
  assert.equal(loadSecrets(path).values.ATLAS_TOKEN, "tok-123");
});

test("upsertSecret replaces every line for the key, including spaced ones", () => {
  const path = storeFile("ATLAS_TOKEN = old\nOTHER=keep\nATLAS_TOKEN=older\n", 0o600);
  upsertSecret(path, "ATLAS_TOKEN", "fresh");
  assert.equal(readFileSync(path, "utf8"), "ATLAS_TOKEN=fresh\nOTHER=keep\n");
});

test("upsertSecret leaves no stale temp file with loose permissions behind", () => {
  const dir = mkdtempSync(join(tmpdir(), "creds-"));
  const path = join(dir, "secrets.env");
  const stale = `${path}.${process.pid}.tmp`;
  writeFileSync(stale, "junk");
  chmodSync(stale, 0o644);
  upsertSecret(path, "ATLAS_TOKEN", "tok-123");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(existsSync(stale), false);
});
