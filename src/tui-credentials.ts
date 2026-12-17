// neo-blessed ships no types; treat as any at the import boundary.
import blessed from "neo-blessed";
import { credentialRows, upsertSecret, type Credential, type CredentialRow } from "./credentials.ts";

export type CredentialsDeps = {
  rows: () => CredentialRow[];
  save: (env: string, value: string) => void;
  location: () => string;
};

export function makeCredentialsDeps(src: {
  manifest: () => Credential[];
  repo: () => string;
  secretsPath: string;
  onSaved: () => void;
}): CredentialsDeps {
  const repo = () => {
    try {
      return src.repo();
    } catch {
      return "";
    }
  };
  return {
    rows: () => {
      try {
        return credentialRows(src.manifest(), repo(), src.secretsPath);
      } catch {
        return [];
      }
    },
    save: (env, value) => {
      upsertSecret(src.secretsPath, env, value);
      src.onSaved();
    },
    location: () => src.secretsPath,
  };
}

export function credentialLines(rows: CredentialRow[]): string[] {
  const nameWidth = Math.max(0, ...rows.map((r) => r.name.length));
  const envWidth = Math.max(0, ...rows.map((r) => r.env.length));
  return rows.map((r) => {
    const status = r.set ? "{green-fg}set{/green-fg}" : "{red-fg}missing{/red-fg}";
    return `${r.name.padEnd(nameWidth)}  ${r.env.padEnd(envWidth)}  ${status}`;
  });
}

export function credentialsFooterHint(editing: boolean): string {
  if (editing) return "enter save   esc cancel";
  return "j/k move   enter set value   esc close";
}

export function saveOutcome(env: string, save: () => void): { ok: boolean; text: string } {
  try {
    save();
    return { ok: true, text: `saved ${env}` };
  } catch (err) {
    return { ok: false, text: `not saved: ${err instanceof Error ? err.message : String(err)}` };
  }
}

export function openCredentials(screen: any, deps: CredentialsDeps, onClose: (changed: boolean) => void): void {
  let changed = false;
  let editing = false;
  let status = "";
  let rows = deps.rows();

  const box: any = blessed.box({
    parent: screen,
    top: "center",
    left: "center",
    width: "70%",
    height: Math.min(rows.length + 7, 20),
    border: { type: "line" },
    label: " credentials ",
    tags: true,
  });
  const list: any = blessed.list({
    parent: box,
    top: 0,
    left: 1,
    right: 1,
    bottom: 3,
    keys: true,
    vi: true,
    tags: true,
    style: { selected: { inverse: true } },
  });
  const footer: any = blessed.text({ parent: box, bottom: 0, left: 1, right: 1, height: 3, tags: true });

  function paint(): void {
    const selected = list.selected ?? 0;
    list.setItems(rows.length > 0 ? credentialLines(rows) : ["no credentials declared for this repo"]);
    list.select(selected);
    const where = `{gray-fg}${blessed.escape(deps.location())}{/gray-fg}`;
    footer.setContent(`${status ? `${status}\n` : ""}${credentialsFooterHint(editing)}\n${where}`);
    screen.render();
  }

  function close(): void {
    box.detach();
    screen.render();
    onClose(changed);
  }

  function readValue(row: CredentialRow): void {
    editing = true;
    status = `{yellow-fg}${blessed.escape(row.hint)}{/yellow-fg}`;
    const input: any = blessed.textbox({
      parent: box,
      top: 0,
      left: 2,
      right: 2,
      height: 3,
      border: { type: "line" },
      label: ` ${row.env} `,
      censor: true,
    });
    paint();
    input.focus();
    screen.render();
    input.readInput((_err: unknown, value: string | null) => {
      input.detach();
      editing = false;
      status = "";
      if (value != null) {
        const out = saveOutcome(row.env, () => deps.save(row.env, value));
        status = out.ok ? `{green-fg}${out.text}{/green-fg}` : `{red-fg}${blessed.escape(out.text)}{/red-fg}`;
        changed = changed || out.ok;
        rows = deps.rows();
      }
      list.focus();
      paint();
    });
  }

  list.key(["enter"], () => {
    const row = rows[list.selected];
    if (row && !editing) readValue(row);
  });
  list.key(["escape", "q"], () => {
    if (!editing) close();
  });
  list.focus();
  paint();
}
