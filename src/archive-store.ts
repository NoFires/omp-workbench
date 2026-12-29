import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { copyFile, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export interface ArchivedSessionMeta {
	readonly id: string;
	readonly path: string;
	readonly cwd: string;
	readonly title: string | undefined;
	readonly firstMessage: string;
	readonly status: string | undefined;
	readonly modifiedMs: number;
	readonly archivedAt: number;
}

export const ARCHIVE_HISTORY_FILE = "history.json";

// Older history files don't record whether the session had artifacts.
type HistoryEntry = ArchivedSessionMeta & { readonly hasSidecar?: boolean };

export function archiveLimit(): number {
	const value = process.env.OMP_WORKBENCH_ARCHIVE_LIMIT?.trim() ?? "";
	const limit = Number(value);
	return /^\d+$/.test(value) && Number.isSafeInteger(limit) && limit > 0 ? limit : 20;
}

function isHistoryEntry(value: unknown): value is HistoryEntry {
	if (typeof value !== "object" || value === null) return false;
	const item = value as Record<string, unknown>;
	return (
		typeof item.id === "string" && /^[^./\\\0][^/\\\0]*$/.test(item.id) &&
		item.id !== ARCHIVE_HISTORY_FILE &&
		typeof item.path === "string" && isAbsolute(item.path) &&
		!item.path.includes("\0") && ![".jsonl", "..jsonl", "...jsonl"].includes(basename(item.path)) &&
		(item.hasSidecar === undefined || typeof item.hasSidecar === "boolean") &&
		typeof item.cwd === "string" &&
		(item.title === undefined || typeof item.title === "string") &&
		typeof item.firstMessage === "string" &&
		(item.status === undefined || typeof item.status === "string") &&
		Number.isFinite(item.modifiedMs) &&
		Number.isFinite(item.archivedAt)
	);
}

function hasCode(error: unknown, code: string): boolean {
	return (error as NodeJS.ErrnoException)?.code === code;
}

async function inspect(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (hasCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

// Publish a nonempty lock directory atomically. Only the dead owner's unique
// marker can be removed by a waiter; it cannot unlock a subsequent writer.
async function withArchiveLock<T>(dir: string, work: () => Promise<T>): Promise<T> {
	await mkdir(dir, { recursive: true });
	const lock = join(dir, ".archive-lock");
	const slot = await mkdtemp(join(dir, ".writer-"));
	const owner = `${process.pid}-${basename(slot)}`;
	try {
		await mkdir(join(slot, owner));
		const deadline = Date.now() + 30_000;
		for (;;) {
			try {
				await rename(slot, lock);
				break;
			} catch (error) {
				if (!hasCode(error, "EEXIST") && !hasCode(error, "ENOTEMPTY")) throw error;
			}
			if (Date.now() >= deadline) throw new Error("Archive is busy; try again");
			try {
				const [marker] = await readdir(lock);
				const pid = marker?.match(/^(\d+)-\.writer-/)?.[1];
				if (pid) {
					try {
						process.kill(Number(pid), 0);
					} catch (error) {
						if (hasCode(error, "ESRCH")) await rmdir(join(lock, marker!));
						else if (!hasCode(error, "EPERM")) throw error;
					}
				}
			} catch (error) {
				if (!hasCode(error, "ENOENT")) throw error;
			}
			await delay(20);
		}
		try {
			return await work();
		} finally {
			await rename(lock, slot);
		}
	} finally {
		await rm(slot, { recursive: true, force: true });
	}
}

async function readHistory(dir: string, strict: boolean): Promise<HistoryEntry[]> {
	const path = join(dir, ARCHIVE_HISTORY_FILE);
	const file = await inspect(path);
	if (!file) return [];
	if (!file.isFile()) throw new Error("Invalid archive history file");
	let parsed: unknown;
	try {
		parsed = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		if (!strict && error instanceof SyntaxError) return [];
		throw error;
	}
	if (!strict) return Array.isArray(parsed) ? parsed.filter(isHistoryEntry) : [];
	if (!Array.isArray(parsed) || !parsed.every(isHistoryEntry)) {
		throw new Error("Invalid archive history; refusing to overwrite it");
	}
	// Two records for one payload would let eviction or restore of either
	// delete the other's backup, including a just-committed session.
	const ids = new Set<string>();
	const paths = new Set<string>();
	for (const entry of parsed) {
		if (ids.has(entry.id) || paths.has(entry.path)) throw new Error("Duplicate entries in archive history");
		ids.add(entry.id);
		paths.add(entry.path);
	}
	return parsed;
}

async function writeHistory(dir: string, history: readonly HistoryEntry[]): Promise<void> {
	const temp = join(dir, `.history-${randomUUID()}`);
	try {
		await writeFile(temp, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o600, flag: "wx", flush: true });
		await rename(temp, join(dir, ARCHIVE_HISTORY_FILE));
	} catch (error) {
		if (!hasCode(error, "EEXIST")) await rm(temp, { force: true });
		throw error;
	}
}

function backupFile(dir: string, entry: ArchivedSessionMeta): string {
	return join(dir, `${entry.id}.jsonl`);
}

async function available(dir: string, history: HistoryEntry[]): Promise<HistoryEntry[]> {
	const present = await Promise.all(history.map(entry => inspect(backupFile(dir, entry))));
	return history.filter((_, i) => present[i]?.isFile());
}

export async function loadArchiveHistory(archivedDir: string): Promise<ArchivedSessionMeta[]> {
	const entries = await available(archivedDir, await readHistory(archivedDir, false));
	return entries.map(({ hasSidecar: _, ...meta }) => meta);
}

function checkPaths(dir: string, meta: ArchivedSessionMeta): void {
	if (!isHistoryEntry(meta)) throw new Error("Invalid archive metadata");
	const file = resolve(meta.path);
	const sidecar = file.replace(/\.jsonl$/, "");
	const archive = resolve(dir);
	if (file.startsWith(archive + sep) || archive === sidecar || archive.startsWith(sidecar + sep)) {
		throw new Error("Session and archive paths overlap");
	}
}

async function sidecarOf(file: string): Promise<string | undefined> {
	if (!file.endsWith(".jsonl")) return undefined;
	const path = file.slice(0, -".jsonl".length);
	const info = await inspect(path);
	if (!info) return undefined;
	if (!info.isDirectory()) throw new Error(`Expected a sidecar directory: ${path}`);
	return path;
}

async function fileDigest(path: string): Promise<string> {
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path)) hash.update(chunk);
	return hash.digest("hex");
}

// A failed drop may leave either half in place. Only reuse exact matches;
// never merge an old artifact tree with artifacts from a different session.
async function identical(a: string, b: string): Promise<boolean> {
	const left = await lstat(a);
	const right = await inspect(b);
	if (!right) return false;
	if (left.isDirectory() && right.isDirectory()) {
		const names = await readdir(a);
		if (names.length !== (await readdir(b)).length) return false;
		for (const name of names) {
			if (!(await identical(join(a, name), join(b, name)))) return false;
		}
		return true;
	}
	if (left.isSymbolicLink() && right.isSymbolicLink()) return (await readlink(a)) === (await readlink(b));
	return left.isFile() && right.isFile() && left.size === right.size && (await fileDigest(a)) === (await fileDigest(b));
}

async function copySession(source: string, sidecar: string | undefined, target: string, reuse: boolean): Promise<void> {
	const targetSidecar = await sidecarOf(target);
	const existing = await inspect(target);
	if (existing && (!reuse || !(await identical(source, target)))) {
		throw new Error(`Session file already exists: ${target}`);
	}
	if (targetSidecar && (!reuse || !sidecar || !(await identical(sidecar, targetSidecar)))) {
		throw new Error(`Sidecar already exists: ${targetSidecar}`);
	}
	if (sidecar && !target.endsWith(".jsonl")) throw new Error("Cannot determine sidecar destination");
	if (existing && (!sidecar || targetSidecar)) return;

	const parent = dirname(target);
	await mkdir(parent, { recursive: true });
	const stage = await mkdtemp(join(parent, ".session-"));
	try {
		const transcript = join(stage, "transcript");
		const artifacts = join(stage, "artifacts");
		if (!existing) await copyFile(source, transcript);
		let installed: string | undefined;
		if (sidecar && !targetSidecar) {
			await cp(sidecar, artifacts, { recursive: true, verbatimSymlinks: true });
			const destination = target.slice(0, -".jsonl".length);
			if (await inspect(destination)) throw new Error(`Sidecar already exists: ${destination}`);
			await rename(artifacts, destination);
			installed = destination;
		}
		// Publish the transcript last and without replacing a concurrent creator.
		try {
			if (!existing) await link(transcript, target);
		} catch (error) {
			if (installed) await rename(installed, artifacts);
			throw error;
		}
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}

async function removeBackup(dir: string, entry: HistoryEntry): Promise<void> {
	const file = backupFile(dir, entry);
	const sidecar = entry.hasSidecar === false ? undefined : await sidecarOf(file);
	await rm(file, { force: true });
	if (sidecar) await rm(sidecar, { recursive: true, force: true });
}

export async function archiveSessionWithBackup(
	archivedDir: string,
	meta: ArchivedSessionMeta,
	drop: () => Promise<void>,
): Promise<void> {
	checkPaths(archivedDir, meta);
	await withArchiveLock(archivedDir, async () => {
		const history = await available(archivedDir, await readHistory(archivedDir, true));
		if (!(await lstat(meta.path)).isFile()) throw new Error("Expected a regular session file");
		const sidecar = await sidecarOf(meta.path);
		const backup = backupFile(archivedDir, meta);
		const prior = history.find(entry => entry.id === meta.id || entry.path === meta.path);
		if (prior && (prior.id !== meta.id || prior.path !== meta.path ||
			Boolean(await sidecarOf(backup)) !== Boolean(sidecar) ||
			(prior.hasSidecar !== undefined && prior.hasSidecar !== Boolean(sidecar)))) {
			throw new Error("A different archive already exists for this session");
		}
		await copySession(meta.path, sidecar, backup, !!prior);
		const entry = { ...meta, hasSidecar: !!sidecar };
		const next = history.filter(item => item !== prior);
		next.push(entry);
		try {
			await writeHistory(archivedDir, next);
		} catch (error) {
			if (!prior) await removeBackup(archivedDir, entry);
			throw error;
		}

		// Even a rejected drop may have unlinked the only other copy. Leave the
		// complete history in place, temporarily over limit, until a drop succeeds.
		await drop();
		const excess = next.length - archiveLimit();
		if (excess > 0) {
			await writeHistory(archivedDir, next.slice(excess));
			for (const old of next.slice(0, excess)) await removeBackup(archivedDir, old);
		}
	});
}

export async function restoreSessionFromArchive(
	archivedDir: string,
	meta: ArchivedSessionMeta,
): Promise<{ ok: boolean; error?: string }> {
	try {
		checkPaths(archivedDir, meta);
		await withArchiveLock(archivedDir, async () => {
			const history = await readHistory(archivedDir, true);
			const entry = history.find(item =>
				item.id === meta.id && item.path === meta.path && item.archivedAt === meta.archivedAt);
			if (!entry) throw new Error("Archived backup is gone or has changed");
			const backup = backupFile(archivedDir, entry);
			const next = history.filter(item => item !== entry);
			const info = await inspect(backup);
			if (!info) {
				await writeHistory(archivedDir, next);
				throw new Error("Archived backup file is gone");
			}
			if (!info.isFile()) throw new Error("Invalid archived session file");
			const sidecar = await sidecarOf(backup);
			if (entry.hasSidecar !== undefined && entry.hasSidecar !== !!sidecar) {
				throw new Error("Archived sidecar is missing or unexpected");
			}
			await copySession(backup, sidecar, entry.path, true);
			await writeHistory(archivedDir, next);
			await removeBackup(archivedDir, entry);
		});
		return { ok: true };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}
