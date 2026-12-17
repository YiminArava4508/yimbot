import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applicable, type Credential, loadSecrets, parseManifest, redact } from "./credentials.ts";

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
