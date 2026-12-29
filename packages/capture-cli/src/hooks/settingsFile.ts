import { HOOK_TIMEOUT_S } from "./limits.ts";
import type { InstallRecord } from "./installs.ts";

export const EVENTS = ["SessionEnd", "PreCompact"] as const;
export type Event = (typeof EVENTS)[number];

/** Single-quotes a path for `sh`: `'` becomes `'\''`. */
export const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

export const SCRIPT_TAIL = "/packages/capture-cli/bin/explorer-capture.mjs";

export function hookCommand(o: { execPath: string; binPath: string; project: string; claudeDir: string }): string {
  return `${shq(o.execPath)} ${shq(o.binPath)} hook --project ${shq(o.project)} --claude-dir ${shq(o.claudeDir)}`;
}

/** Explorer's handlers are recognised by this marker, not by position, so a hand-moved entry is still found (#110 D §4.2). */
export const markerFor = (project: string) => `${SCRIPT_TAIL}' hook --project ${shq(project)}`;

export const isExplorerHandler = (h: unknown, project: string): boolean => !!h && typeof h === "object" && typeof (h as { command?: unknown }).command === "string" && (h as { command: string }).command.includes(markerFor(project));

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v);

export class SettingsShapeError extends Error {}

export function handlerFor(command: string): Json {
  return { type: "command", command, timeout: HOOK_TIMEOUT_S };
}

/** Which of Explorer's handlers are in `settings` for this project: the event, the group index and the handler index. */
export function findHandlers(settings: Json, project: string): { event: Event; group: number; handler: number; command: string }[] {
  const out: { event: Event; group: number; handler: number; command: string }[] = [];
  const hooks = settings.hooks;
  if (!isObj(hooks)) return out;
  for (const event of EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    groups.forEach((g, gi) => {
      if (!isObj(g) || !Array.isArray(g.hooks)) return;
      g.hooks.forEach((h, hi) => {
        if (isExplorerHandler(h, project)) out.push({ event, group: gi, handler: hi, command: (h as { command: string }).command });
      });
    });
  }
  return out;
}

/** Adds one handler to each event, keeping everything else as parsed. Returns what it had to create so uninstall can undo exactly that. */
export function addHandlers(settings: Json, command: string): { settings: Json; created: Pick<InstallRecord["created"], "hooks" | "SessionEnd" | "PreCompact"> } {
  if (settings.hooks !== undefined && !isObj(settings.hooks)) throw new SettingsShapeError('"hooks" in the settings file is not an object');
  const created = { hooks: settings.hooks === undefined, SessionEnd: false, PreCompact: false };
  const hooks: Json = isObj(settings.hooks) ? settings.hooks : {};
  for (const event of EVENTS) {
    const existing = hooks[event];
    if (existing !== undefined && !Array.isArray(existing)) throw new SettingsShapeError(`"hooks.${event}" in the settings file is not a list`);
    created[event] = existing === undefined;
    hooks[event] = [...(existing ?? []), { hooks: [handlerFor(command)] }];
  }
  return { settings: { ...settings, hooks }, created };
}

/** Rewrites the command of Explorer's existing handlers (for `install` when the Node or checkout path moved). */
export function rewriteCommand(settings: Json, project: string, command: string): Json {
  const next = structuredClone(settings);
  for (const { event, group, handler } of findHandlers(next, project)) {
    const h = ((next.hooks as Json)[event] as Json[])[group]!.hooks as Json[];
    h[handler] = { ...(h[handler] as Json), command };
  }
  return next;
}

/** Removes exactly Explorer's handlers. Groups and arrays left empty go away; the `hooks` object goes too, but only containers the install created. */
export function removeHandlers(settings: Json, project: string, created: InstallRecord["created"] | null): { settings: Json; removed: number } {
  const next = structuredClone(settings);
  const hooks = next.hooks;
  if (!isObj(hooks)) return { settings: next, removed: 0 };
  let removed = 0;
  for (const event of EVENTS) {
    const groups = hooks[event];
    if (!Array.isArray(groups)) continue;
    const keptGroups: unknown[] = [];
    for (const g of groups) {
      if (!isObj(g) || !Array.isArray(g.hooks)) {
        keptGroups.push(g);
        continue;
      }
      const before = g.hooks.length;
      const rest = g.hooks.filter((h: unknown) => !isExplorerHandler(h, project));
      removed += before - rest.length;
      if (rest.length === before) keptGroups.push(g);
      else if (rest.length) keptGroups.push({ ...g, hooks: rest });
      // a group left with no handlers is dropped
    }
    if (keptGroups.length) hooks[event] = keptGroups;
    else if (created?.[event]) delete hooks[event];
    else hooks[event] = keptGroups;
  }
  if (Object.keys(hooks).length === 0 && created?.hooks) delete next.hooks;
  return { settings: next, removed };
}

export const stringify = (settings: Json) => `${JSON.stringify(settings, null, 2)}\n`;
