import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { SessionInfo } from "@oh-my-pi/pi-coding-agent";
import { statusKind } from "./agents-format.ts";

export type Group = "Pinned" | "Working" | "Stopped" | "Completed" | "Failed" | "Idle";
export type GroupMode = "directory" | "state";
const GROUP_ORDER: readonly Group[] = ["Pinned", "Working", "Stopped", "Completed", "Failed", "Idle"];
const GROUPS = { working: "Working", stopped: "Stopped", done: "Completed", failed: "Failed", idle: "Idle" } as const;

export type ListRow =
	| { kind: "header"; label: string; count: number; group?: Group; folded: boolean; first: string }
	| { kind: "session"; session: SessionInfo; pinned: boolean };

export interface Cursor {
	id: string;
	cwd: string;
}

export function preferredPath(sessions: readonly SessionInfo[], cursor?: Cursor, currentPath?: string): string | undefined {
	const remembered = cursor && (sessions.find(s => s.id === cursor.id) ?? sessions.find(s => s.cwd === cursor.cwd));
	return remembered?.path ?? sessions.find(s => s.path === currentPath)?.path ?? sessions[0]?.path;
}

export async function loadCursor(dir: string): Promise<Cursor | undefined> {
	try {
		const cursor = JSON.parse(await readFile(join(dir, "workbench-selection.json"), "utf8"));
		if (typeof cursor?.id === "string" && typeof cursor.cwd === "string") return cursor;
	} catch (err) {
		if (!(err instanceof SyntaxError) && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/** Save only identity, never a prompt, preview or title. Concurrent terminals are last-close-wins. */
export async function saveCursor(dir: string, { id, cwd }: Cursor): Promise<void> {
	const file = join(dir, "workbench-selection.json");
	const tmp = `${file}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify({ id, cwd }), { flag: "wx", mode: 0o600 });
		await rename(tmp, file);
	} catch (err) {
		await rm(tmp, { force: true });
		throw err;
	}
}

export interface SessionLayout {
	rows: Array<ListRow | undefined>;
	order: SessionInfo[];
	positions: Map<string, { index: number; line: number; key: string; folded: boolean }>;
}

/** One stable navigation stop per visible session, or per folded header. */
export function sessionLayout(
	sessions: readonly SessionInfo[], pins: ReadonlySet<string>, mode: GroupMode, here: string,
	busyPath: string | undefined, folded: ReadonlySet<string>,
): SessionLayout {
	const groups = new Map<string, SessionInfo[]>();
	const current = resolve(here);
	let hereKey: string | undefined;
	for (const session of sessions) {
		const key = pins.has(session.id) ? "Pinned" : mode === "state"
			? (busyPath === session.path ? "Working" : GROUPS[statusKind(session.status)])
			: `dir:${session.cwd || "(unknown)"}`;
		const existing = groups.get(key);
		if (existing) existing.push(session);
		else {
			groups.set(key, [session]);
			if (key.startsWith("dir:") && session.cwd && resolve(session.cwd) === current) hereKey = key;
		}
	}
	const rows: Array<ListRow | undefined> = [];
	const order: SessionInfo[] = [];
	const positions: SessionLayout["positions"] = new Map();
	function append(key: string): void {
		const members = groups.get(key);
		if (!members) return;
		const group = key.startsWith("dir:") ? undefined : key as Group;
		const collapsed = folded.has(key);
		if (rows.length) rows.push(undefined);
		rows.push({ kind: "header", label: group ?? key.slice(4), count: members.length, group, folded: collapsed, first: members[0].path });
		for (const session of members) {
			positions.set(session.path, { index: order.length, line: rows.length - Number(collapsed), key, folded: collapsed });
			order.push(session);
			if (collapsed) break;
			rows.push({ kind: "session", session, pinned: group === "Pinned" });
		}
	}
	if (mode === "state") {
		for (const key of GROUP_ORDER) append(key);
	} else {
		append("Pinned");
		if (hereKey) append(hereKey);
		for (const key of groups.keys()) if (key !== "Pinned" && key !== hereKey) append(key);
	}
	return { rows, order, positions };
}
