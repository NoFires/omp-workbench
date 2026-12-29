import { type FileHandle, open } from "node:fs/promises";

/** Enough of a session file to hold its header records without reading a 20 MB transcript. */
const HEADER_BYTES = 8192;
const HEADER_LINES = 6;
const HEADER_CONCURRENCY = 16;

/** The `type: "session"` record at the top of a session file. */
export interface SessionHeader {
	readonly id: string;
	/** Session id this file continues; set only when omp republished a leased session. */
	readonly continuationOf?: string;
	readonly timestamp?: string;
}

export interface SessionRef {
	readonly path: string;
	readonly id: string;
	readonly modified?: Date;
	readonly size?: number;
	readonly created?: Date;
	readonly continuationOf?: string;
}

// Current omp includes the header in complete picker rows, backed by its stat-keyed
// scan cache. Only older/synthetic rows need our own bounded header cache.
const headerCache = new Map<string, { mtime: number; size: number; header: SessionHeader }>();

async function headerFor(session: SessionRef): Promise<SessionHeader | undefined> {
	if ("continuationOf" in session) {
		const created = session.created;
		return {
			id: session.id,
			continuationOf: session.continuationOf,
			timestamp: created && Number.isFinite(created.getTime()) ? created.toISOString() : undefined,
		};
	}
	const mtime = session.modified?.getTime();
	if (mtime === undefined || session.size === undefined) return readSessionHeader(session.path);
	const cached = headerCache.get(session.path);
	if (cached && cached.mtime === mtime && cached.size === session.size && cached.header.id === session.id) {
		return cached.header;
	}
	const header = await readSessionHeader(session.path);
	if (header?.id === session.id) {
		if (headerCache.size >= 4096) headerCache.delete(headerCache.keys().next().value!);
		headerCache.set(session.path, { mtime, size: session.size, header });
	}
	return header;
}

/** Read a session file's header record; `undefined` when the file is gone or unparsable. */
export async function readSessionHeader(path: string): Promise<SessionHeader | undefined> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(path, "r");
		const buffer = Buffer.alloc(HEADER_BYTES);
		const { bytesRead } = await handle.read(buffer, 0, HEADER_BYTES, 0);
		const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n", HEADER_LINES);
		for (const line of lines) {
			if (!line.trim()) continue;
			let parsed: unknown;
			try {
				parsed = JSON.parse(line);
			} catch {
				continue;
			}
			if (typeof parsed !== "object" || parsed === null) continue;
			const record = parsed as { type?: unknown; id?: unknown; continuationOf?: unknown; timestamp?: unknown };
			if (record.type !== "session") continue;
			if (typeof record.id !== "string" || record.id.length === 0) return undefined;
			return {
				id: record.id,
				continuationOf: typeof record.continuationOf === "string" ? record.continuationOf : undefined,
				timestamp: typeof record.timestamp === "string" ? record.timestamp : undefined,
			};
		}
		return undefined;
	} catch {
		return undefined;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

async function readHeaders<T>(items: readonly T[], read: (item: T) => Promise<SessionHeader | undefined>) {
	const headers: Array<SessionHeader | undefined> = [];
	for (let start = 0; start < items.length; start += HEADER_CONCURRENCY) {
		const batch = items.slice(start, start + HEADER_CONCURRENCY).map(read);
		headers.push(...(await Promise.all(batch)));
	}
	return headers;
}

/**
 * Map each listed session to the newest file of its conversation.
 *
 * omp never writes a session whose file lease another live process holds: its
 * first write republishes the whole transcript into a fresh sibling whose header
 * names the old session in `continuationOf` (see `omp://session.md`). Switching
 * back to the old file then copies it again, so the list gains one 20 MB row per
 * attach. Following the chain here picks the file the conversation actually
 * lives in. Deliberate forks set `parentSession` without `continuationOf`, so
 * they stay separate rows.
 */
export async function resolveContinuations(sessions: readonly SessionRef[]): Promise<Map<string, string>> {
	if (sessions.length < 2) return new Map();
	const headers = await readHeaders(sessions, headerFor);
	const byId = new Map<string, string>();
	for (const session of sessions) byId.set(session.id, session.path);
	const parentOf = new Map<string, string>();
	const stampedAt = new Map<string, string>();
	for (let index = 0; index < sessions.length; index += 1) {
		const session = sessions[index] as SessionRef;
		const header = headers[index];
		if (!header?.continuationOf) continue;
		const parentPath = byId.get(header.continuationOf);
		if (parentPath && parentPath !== session.path) parentOf.set(session.path, parentPath);
		if (header.timestamp) stampedAt.set(session.path, header.timestamp);
	}
	if (parentOf.size === 0) return new Map();

	const rootOf = new Map<string, string>();
	const rootOfPath = (path: string): string => {
		const known = rootOf.get(path);
		if (known) return known;
		const chain = [path];
		const seen = new Set([path]);
		let current = path;
		for (;;) {
			const parent = parentOf.get(current);
			if (!parent || seen.has(parent)) break;
			const root = rootOf.get(parent);
			if (root) {
				current = root;
				break;
			}
			seen.add(parent);
			chain.push(parent);
			current = parent;
		}
		for (const node of chain) rootOf.set(node, current);
		return current;
	};

	const newest = new Map<string, string>();
	for (const session of sessions) {
		const root = rootOfPath(session.path);
		const previous = newest.get(root);
		if (!previous) {
			newest.set(root, session.path);
			continue;
		}
		const candidate = stampedAt.get(session.path) ?? "";
		const kept = stampedAt.get(previous) ?? "";
		if (candidate > kept) newest.set(root, session.path);
	}

	const continuations = new Map<string, string>();
	for (const session of sessions) {
		const head = newest.get(rootOfPath(session.path));
		if (head && head !== session.path) continuations.set(session.path, head);
	}
	return continuations;
}

/**
 * Rows to show: superseded copies of a conversation are hidden, except that the
 * open session is never hidden — it keeps its own row next to the newest copy so
 * the list still shows where you are.
 */
export function visibleSessions<T extends SessionRef>(
	sessions: readonly T[],
	continuations: ReadonlyMap<string, string>,
	currentPath: string | undefined,
): T[] {
	if (continuations.size === 0) return [...sessions];
	const currentSuperseded = currentPath !== undefined && continuations.has(currentPath);
	return sessions.filter(session => {
		const head = continuations.get(session.path);
		if (!head) return true;
		if (session.path === currentPath) return true;
		// The open session continues in a newer file: keep that successor visible too
		// so the list never hides the file the conversation actually lives in.
		return currentSuperseded && head === currentPath;
	});
}
