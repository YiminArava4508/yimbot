import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeCredentialsDeps, credentialLines, credentialsFooterHint, saveOutcome } from "./tui-credentials.ts";

const rows = [
  { name: "atlas", env: "ATLAS_TOKEN", hint: "h", set: true },
  { name: "posthog", env: "POSTHOG_KEY", hint: "h", set: false },
];

test("credentialLines marks each row set or missing and never shows a value", () => {
  const lines = credentialLines(rows);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /atlas/);
  assert.match(lines[0], /ATLAS_TOKEN/);
  assert.match(lines[0], /set/);
  assert.match(lines[1], /missing/);
});

test("credentialLines pads names so the env column lines up", () => {
  const [a, b] = credentialLines(rows).map((l) => l.replace(/\{[^{}]*\}/g, ""));
  assert.equal(a.indexOf("ATLAS_TOKEN"), b.indexOf("POSTHOG_KEY"));
});

test("credentialsFooterHint changes while a value is being typed", () => {
  assert.match(credentialsFooterHint(false), /enter/);
  assert.match(credentialsFooterHint(true), /esc cancel/);
});

test("saveOutcome reports the saved env var name without the value", () => {
  assert.deepEqual(saveOutcome("ATLAS_TOKEN", () => {}), { ok: true, text: "saved ATLAS_TOKEN" });
});

test("saveOutcome turns a save failure into a message with no secret in it", () => {
  const out = saveOutcome("ATLAS_TOKEN", () => {
    throw new Error("value is empty");
  });
  assert.deepEqual(out, { ok: false, text: "not saved: value is empty" });
});

const manifest = [{ name: "atlas", env: "ATLAS_TOKEN", check: "true", hint: "h" }];

function depsAt(extra: Partial<Parameters<typeof makeCredentialsDeps>[0]> = {}) {
  const secretsPath = join(mkdtempSync(join(tmpdir(), "tuicreds-")), "secrets.env");
  const saved: number[] = [];
  const deps = makeCredentialsDeps({
    manifest: () => manifest,
    repo: () => "o/r",
    secretsPath,
    onSaved: () => saved.push(1),
    ...extra,
  });
  return { deps, secretsPath, saved };
}

test("makeCredentialsDeps saves to the store and notifies the daemon", () => {
  const { deps, secretsPath, saved } = depsAt();
  assert.equal(deps.rows()[0].set, false);
  deps.save("ATLAS_TOKEN", "tok-123");
  assert.equal(readFileSync(secretsPath, "utf8"), "ATLAS_TOKEN=tok-123\n");
  assert.equal(deps.rows()[0].set, true);
  assert.equal(saved.length, 1);
  assert.equal(deps.location(), secretsPath);
});

test("makeCredentialsDeps does not notify when the save fails", () => {
  const { deps, saved } = depsAt();
  assert.throws(() => deps.save("ATLAS_TOKEN", " "));
  assert.equal(saved.length, 0);
});

test("makeCredentialsDeps shows no rows when the manifest cannot be read", () => {
  const { deps } = depsAt({
    manifest: () => {
      throw new Error("bad manifest");
    },
  });
  assert.deepEqual(deps.rows(), []);
});

test("makeCredentialsDeps treats an unknown repo as empty slug", () => {
  const { deps } = depsAt({
    repo: () => {
      throw new Error("no git");
    },
  });
  assert.equal(deps.rows().length, 1);
});
