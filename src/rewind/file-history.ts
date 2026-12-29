import { createHash, randomUUID } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, chmod, copyFile, mkdir, readFile, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
	REWIND_ENTRY_TYPE,
	REWIND_ENTRY_VERSION,
	type Checkpoint,
	type CheckpointRecord,
	type CheckpointSnapshotRecord,
	type FileVersion,
	type GitCheckpoint,
	type RestoreResult,
} from "./types.ts";

interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export interface CaptureResult {
	files: Record<string, FileVersion>;
	errors: Array<{ path: string; error: string }>;
}

export interface DiffResult {
	changedFiles: string[];
	additions: number;
	deletions: number;
	errors: Array<{ path: string; error: string }>;
}

const SAFE_STORAGE_COMPONENT = /^[A-Za-z0-9._@-]+$/;

function isSafeStorageComponent(value: string): boolean {
	return value !== "." && value !== ".." && SAFE_STORAGE_COMPONENT.test(value);
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isNotFound(error: unknown): boolean {
	return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

function isFileVersion(value: unknown): value is FileVersion {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<FileVersion>;
	return (
		(candidate.backupFileName === null ||
			(typeof candidate.backupFileName === "string" && isSafeStorageComponent(candidate.backupFileName))) &&
		typeof candidate.storeId === "string" &&
		isSafeStorageComponent(candidate.storeId) &&
		(candidate.mode === undefined || typeof candidate.mode === "number")
	);
}

function isGitCheckpoint(value: unknown): value is GitCheckpoint {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<GitCheckpoint>;
	return (
		typeof candidate.repositoryRoot === "string" &&
		isAbsolute(candidate.repositoryRoot) &&
		typeof candidate.head === "string" &&
		/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(candidate.head) &&
		(candidate.branch === null ||
			(typeof candidate.branch === "string" && candidate.branch.startsWith("refs/") && !/[\r\n\0]/.test(candidate.branch)))
	);
}

export function isCheckpointRecord(value: unknown): value is CheckpointRecord {
	if (typeof value !== "object" || value === null) return false;
	const candidate = value as Partial<CheckpointRecord>;
	if (
		candidate.version !== REWIND_ENTRY_VERSION ||
		(candidate.kind !== "snapshot" && candidate.kind !== "update") ||
		typeof candidate.userEntryId !== "string" ||
		typeof candidate.files !== "object" ||
		candidate.files === null
	) {
		return false;
	}
	if (!Object.values(candidate.files).every(isFileVersion)) return false;
	if (candidate.kind === "snapshot") {
		return (
			typeof candidate.prompt === "string" &&
			typeof candidate.cwd === "string" &&
			typeof candidate.timestamp === "string" &&
			(candidate.git === undefined || isGitCheckpoint(candidate.git))
		);
	}
	return true;
}

export function recordsFromEntries(entries: readonly EntryLike[]): CheckpointRecord[] {
	const records: CheckpointRecord[] = [];
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== REWIND_ENTRY_TYPE) continue;
		if (isCheckpointRecord(entry.data)) records.push(entry.data);
	}
	return records;
}

export class CheckpointHistory {
	private readonly checkpoints = new Map<string, Checkpoint>();
	private readonly order: string[] = [];
	private readonly firstVersions = new Map<string, FileVersion>();

	constructor(records: readonly CheckpointRecord[] = []) {
		for (const record of records) this.apply(record);
	}

	apply(record: CheckpointRecord): void {
		if (record.kind === "snapshot") {
			const existing = this.checkpoints.get(record.userEntryId);
			const checkpoint: Checkpoint = {
				userEntryId: record.userEntryId,
				prompt: record.prompt,
				cwd: record.cwd,
				timestamp: record.timestamp,
				files: { ...record.files },
				...(record.git ? { git: record.git } : {}),
			};
			this.checkpoints.set(record.userEntryId, checkpoint);
			if (!existing) this.order.push(record.userEntryId);
		} else {
			const checkpoint = this.checkpoints.get(record.userEntryId);
			if (!checkpoint) return;
			Object.assign(checkpoint.files, record.files);
		}

		for (const [trackingPath, version] of Object.entries(record.files)) {
			if (!this.firstVersions.has(trackingPath)) {
				this.firstVersions.set(trackingPath, version);
			}
		}
	}

	get(userEntryId: string): Checkpoint | undefined {
		return this.checkpoints.get(userEntryId);
	}

	list(): Checkpoint[] {
		return this.order.flatMap((id) => {
			const checkpoint = this.checkpoints.get(id);
			return checkpoint ? [checkpoint] : [];
		});
	}

	latest(): Checkpoint | undefined {
		const id = this.order.at(-1);
		return id ? this.checkpoints.get(id) : undefined;
	}

	getTrackedPaths(): IterableIterator<string> {
		return this.firstVersions.keys();
	}

	getVersion(checkpoint: Checkpoint, trackingPath: string): FileVersion | undefined {
		return checkpoint.files[trackingPath] ?? this.firstVersions.get(trackingPath);
	}
}

export function makeTrackingPath(cwd: string, filePath: string): string {
	const absolutePath = resolve(cwd, filePath);
	const relativePath = relative(cwd, absolutePath);
	if (relativePath !== "" && relativePath !== ".." && !relativePath.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)) {
		return relativePath;
	}
	if (relativePath === "") return ".";
	return absolutePath;
}

export function resolveTrackingPath(cwd: string, trackingPath: string): string {
	return isAbsolute(trackingPath) ? trackingPath : resolve(cwd, trackingPath);
}

function backupDirectory(agentDir: string, storeId: string): string {
	if (!isSafeStorageComponent(storeId)) throw new Error("Invalid checkpoint store ID");
	return join(agentDir, "file-history", storeId);
}

export function resolveBackupPath(agentDir: string, version: FileVersion): string | undefined {
	if (version.backupFileName === null) return undefined;
	if (!isSafeStorageComponent(version.backupFileName)) throw new Error("Invalid checkpoint backup name");
	return join(backupDirectory(agentDir, version.storeId), version.backupFileName);
}

function backupName(filePath: string): string {
	const pathHash = createHash("sha256").update(filePath).digest("hex").slice(0, 16);
	return `${pathHash}@${randomUUID()}`;
}

export async function captureFileVersion(filePath: string, agentDir: string, storeId: string): Promise<FileVersion> {
	let fileStats;
	try {
		fileStats = await stat(filePath);
	} catch (error) {
		if (isNotFound(error)) return { backupFileName: null, storeId };
		throw error;
	}
	if (!fileStats.isFile()) throw new Error("Checkpoint targets must be regular files");

	const fileName = backupName(filePath);
	const destination = join(backupDirectory(agentDir, storeId), fileName);
	await mkdir(backupDirectory(agentDir, storeId), { recursive: true });
	await copyFile(filePath, destination);
	await chmod(destination, fileStats.mode);
	return { backupFileName: fileName, mode: fileStats.mode, storeId };
}

// Preserve path order without creating a promise (or a result slot) for every tracked file.
async function* fileWork<T>(
	paths: Iterable<string>,
	work: (path: string) => Promise<T>,
	signal?: AbortSignal,
): AsyncGenerator<T> {
	const batch: Promise<T>[] = [];
	for (const path of paths) {
		signal?.throwIfAborted();
		batch.push(work(path));
		if (batch.length === 4) {
			yield* await Promise.all(batch);
			batch.length = 0;
		}
	}
	if (batch.length) yield* await Promise.all(batch);
	signal?.throwIfAborted();
}

export async function captureTrackedFiles(
	trackingPaths: Iterable<string>,
	cwd: string,
	agentDir: string,
	storeId: string,
	previousVersions?: Readonly<Record<string, FileVersion>>,
): Promise<CaptureResult> {
	const files: Record<string, FileVersion> = {};
	const errors: CaptureResult["errors"] = [];
	const captures = fileWork(trackingPaths, async (trackingPath) => {
		const filePath = resolveTrackingPath(cwd, trackingPath);
		try {
			const prev = previousVersions?.[trackingPath];
			const version = prev && !(await fileDiffers(filePath, prev, agentDir))
				? prev : await captureFileVersion(filePath, agentDir, storeId);
			return { trackingPath, version };
		} catch (error) {
			return { path: filePath, error: errorMessage(error) };
		}
	});
	for await (const capture of captures) {
		if (capture.version) files[capture.trackingPath] = capture.version;
		else errors.push(capture);
	}
	return { files, errors };
}

interface FileState {
	stamp: string;
	size: bigint;
	mode: bigint;
	hash?: string;
}

async function inspectFile(path: string): Promise<FileState | undefined> {
	try {
		const s = await stat(path, { bigint: true });
		if (!s.isFile()) throw new Error("Checkpoint targets must be regular files");
		return { stamp: `${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.mtimeNs}:${s.ctimeNs}`, size: s.size, mode: s.mode };
	} catch (error) {
		if (isNotFound(error)) return undefined;
		throw error;
	}
}

async function hashFile(path: string, state: FileState, signal?: AbortSignal): Promise<string> {
	if (state.hash !== undefined) return state.hash;
	const hash = createHash("sha256");
	for await (const chunk of createReadStream(path, { signal })) hash.update(chunk);
	state.hash = hash.digest("hex");
	return state.hash;
}

async function differs(
	path: string, current: FileState | undefined,
	source: string | undefined, backup: FileState | undefined,
	signal?: AbortSignal,
): Promise<boolean> {
	if (!source) return !!current;
	if (!backup || !current || current.mode !== backup.mode || current.size !== backup.size) return true;
	const [a, b] = await Promise.all([hashFile(path, current, signal), hashFile(source, backup, signal)]);
	return a !== b;
}

export async function fileDiffers(filePath: string, version: FileVersion, agentDir: string): Promise<boolean> {
	const source = resolveBackupPath(agentDir, version);
	const [current, backup] = await Promise.all([inspectFile(filePath), source ? inspectFile(source) : undefined]);
	return differs(filePath, current, source, backup);
}

export interface LineChanges {
	additions: number;
	deletions: number;
}

function textLines(text: string): string[] {
	if (text.length === 0) return [];
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.at(-1) === "") lines.pop();
	return lines;
}

const MAX_DIFF_DISTANCE = 2000;

export function countLineChanges(beforeText: string, afterText: string): LineChanges {
	if (beforeText === afterText) return { additions: 0, deletions: 0 };
	const beforeAll = textLines(beforeText);
	const afterAll = textLines(afterText);

	let prefix = 0;
	const minLen = Math.min(beforeAll.length, afterAll.length);
	while (prefix < minLen && beforeAll[prefix] === afterAll[prefix]) prefix += 1;

	let suffix = 0;
	while (
		suffix < minLen - prefix &&
		beforeAll[beforeAll.length - 1 - suffix] === afterAll[afterAll.length - 1 - suffix]
	) {
		suffix += 1;
	}

	const before = beforeAll.length - prefix - suffix;
	const after = afterAll.length - prefix - suffix;
	if (!before || !after || Math.abs(after - before) > MAX_DIFF_DISTANCE) return { additions: after, deletions: before };

	const maximumDistance = Math.min(before + after, MAX_DIFF_DISTANCE);
	const offset = maximumDistance + 1;
	const furthest = new Int32Array(2 * offset + 1);

	for (let distance = 0; distance <= maximumDistance; distance += 1) {
		for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
			const down = furthest[offset + diagonal + 1]!;
			const right = furthest[offset + diagonal - 1]! + 1;
			let x = diagonal === -distance || (diagonal !== distance && right < down) ? down : right;
			let y = x - diagonal;
			while (x < before && y < after && beforeAll[prefix + x] === afterAll[prefix + y]) {
				x += 1;
				y += 1;
			}
			furthest[offset + diagonal] = x;
			if (x >= before && y >= after) {
				return {
					additions: (distance + after - before) / 2,
					deletions: (distance + before - after) / 2,
				};
			}
		}
	}
	return { additions: after, deletions: before };
}

// One cache per picker. Re-stat both sides on reuse; retain only hashes and the last
// comparison per working path, never file contents. Confirmation gets a fresh cache.
export class DiffCache {
	private readonly states = new Map<string, FileState | undefined>();
	private readonly comparisons = new Map<string, {
		current?: FileState;
		backup?: FileState;
		changes?: LineChanges;
	}>();

	private async inspect(path: string): Promise<FileState | undefined> {
		const fresh = await inspectFile(path);
		const previous = this.states.get(path);
		if (previous && previous.stamp === fresh?.stamp) return previous;
		this.states.set(path, fresh);
		return fresh;
	}

	async checkUnchanged(path: string, backup = false): Promise<void> {
		const fresh = await inspectFile(path);
		if (backup && !fresh) throw new Error(`Missing checkpoint backup: ${path}`);
		if (!this.states.has(path) || this.states.get(path)?.stamp !== fresh?.stamp) {
			throw new Error(`${backup ? "Checkpoint backup" : "File"} changed since comparison; reopen the checkpoint`);
		}
	}

	async compare(
		path: string, source: string | undefined, signal?: AbortSignal, target: "workspace" | "snapshot" = "workspace",
	): Promise<LineChanges | undefined> {
		const [current, backup] = await Promise.all([this.inspect(path), source ? this.inspect(source) : undefined]);
		if (source && !backup) throw new Error(`Missing checkpoint backup: ${source}`);
		if (target === "snapshot" && !current) throw new Error(`Missing checkpoint backup: ${path}`);
		const last = this.comparisons.get(path);
		if (last && last.current === current && last.backup === backup) return last.changes;

		let changes: LineChanges | undefined;
		if (await differs(path, current, source, backup, signal)) {
			const [before, after] = await Promise.all([
				source ? readFile(source, { encoding: "utf8", signal }) : "",
				current ? readFile(path, { encoding: "utf8", signal }) : "",
			]);
			signal?.throwIfAborted();
			changes = countLineChanges(before, after);
		}
		this.comparisons.set(path, { current, backup, changes });
		return changes;
	}
}

async function collectDiff(
	cwd: string,
	paths: Iterable<string>,
	compare: (trackingPath: string, path: string) => Promise<LineChanges | undefined>,
	signal?: AbortSignal,
): Promise<DiffResult> {
	const changedFiles: string[] = [];
	let additions = 0;
	let deletions = 0;
	const errors: DiffResult["errors"] = [];
	const comparisons = fileWork(paths, async (trackingPath) => {
		const path = resolveTrackingPath(cwd, trackingPath);
		try {
			const changes = await compare(trackingPath, path);
			if (changes) return { path, changes };
		} catch (error) {
			return { path, error: errorMessage(error) };
		}
	}, signal);
	for await (const result of comparisons) {
		if (!result) continue;
		if (result.changes) {
			changedFiles.push(result.path);
			additions += result.changes.additions;
			deletions += result.changes.deletions;
		} else errors.push(result);
	}
	return { changedFiles, additions, deletions, errors };
}

/** Restore scope: include files first touched in later turns, against the live workspace. */
export function getCheckpointDiff(
	history: CheckpointHistory,
	checkpoint: Checkpoint,
	agentDir: string,
	cache = new DiffCache(),
	signal?: AbortSignal,
): Promise<DiffResult> {
	return collectDiff(checkpoint.cwd, history.getTrackedPaths(), async (key, path) => {
		const version = history.getVersion(checkpoint, key);
		if (version) return cache.compare(path, resolveBackupPath(agentDir, version), signal);
	}, signal);
}

/**
 * List rows cover one interval, not the entire rewind. A newly touched file's
 * pre-edit version is appended to that turn, never to an earlier question.
 * Only the newest interval has no closing snapshot and needs the working tree.
 */
export function getTurnDiff(
	checkpoint: Checkpoint,
	next: Checkpoint | undefined,
	agentDir: string,
	cache = new DiffCache(),
	signal?: AbortSignal,
): Promise<DiffResult> {
	return collectDiff(checkpoint.cwd, Object.keys(checkpoint.files), async (key, path) => {
		const before = checkpoint.files[key]!;
		if (!next) return cache.compare(path, resolveBackupPath(agentDir, before), signal);
		const nextKey = next.cwd === checkpoint.cwd ? key : makeTrackingPath(next.cwd, path);
		const after = next.files[nextKey];
		if (!after) throw new Error("File was not captured at the next checkpoint");
		if (before.backupFileName === after.backupFileName &&
			(before.backupFileName === null || before.storeId === after.storeId)) return;

		const source = resolveBackupPath(agentDir, before);
		const target = resolveBackupPath(agentDir, after);
		if (target) return cache.compare(target, source, signal, "snapshot");
		// An explicit null version records deletion. A missing backup on disk is an error instead.
		const reversed = await cache.compare(source!, undefined, signal, "snapshot");
		if (reversed) return { additions: 0, deletions: reversed.additions };
	}, signal);
}

async function restoreFile(filePath: string, version: FileVersion, agentDir: string): Promise<boolean> {
	if (version.backupFileName === null) {
		try {
			await unlink(filePath);
			return true;
		} catch (error) {
			if (isNotFound(error)) return false;
			throw error;
		}
	}
	if (!(await fileDiffers(filePath, version, agentDir))) return false;
	const source = resolveBackupPath(agentDir, version);
	if (!source) throw new Error("Checkpoint backup is missing");
	await mkdir(dirname(filePath), { recursive: true });
	await copyFile(source, filePath);
	if (version.mode !== undefined) await chmod(filePath, version.mode);
	return true;
}

export async function restoreCheckpoint(
	history: CheckpointHistory,
	checkpoint: Checkpoint,
	agentDir: string,
	expected?: DiffCache,
	resetGit?: () => Promise<void>,
): Promise<RestoreResult & { cancel: boolean }> {
	const changedFiles: string[] = [];
	const errors: RestoreResult["errors"] = [];
	// Validate even matching backups: a hard reset can change them from redundant to required.
	const checks = fileWork(history.getTrackedPaths(), async (trackingPath) => {
		const version = history.getVersion(checkpoint, trackingPath);
		if (!version) return;
		const path = resolveTrackingPath(checkpoint.cwd, trackingPath);
		try {
			const source = resolveBackupPath(agentDir, version);
			if (source) {
				if (expected) await expected.checkUnchanged(source, true);
				else if (!(await inspectFile(source))) throw new Error(`Missing checkpoint backup: ${source}`);
				await access(source, constants.R_OK);
			}
			if (expected) await expected.checkUnchanged(path);
		} catch (error) {
			return { path, error: errorMessage(error) };
		}
	});
	for await (const error of checks) {
		if (error) errors.push(error);
	}
	if (errors.length) return { changedFiles, errors, cancel: true };
	if (resetGit) await resetGit();
	for (const trackingPath of history.getTrackedPaths()) {
		const version = history.getVersion(checkpoint, trackingPath);
		if (!version) continue;
		const filePath = resolveTrackingPath(checkpoint.cwd, trackingPath);
		try {
			if (await restoreFile(filePath, version, agentDir)) changedFiles.push(filePath);
		} catch (error) {
			errors.push({ path: filePath, error: errorMessage(error) });
		}
	}
	return { changedFiles, errors, cancel: errors.length > 0 };
}

export function createSnapshotRecord(
	userEntryId: string,
	prompt: string,
	cwd: string,
	files: Record<string, FileVersion>,
	git?: GitCheckpoint,
): CheckpointSnapshotRecord {
	return {
		version: REWIND_ENTRY_VERSION,
		kind: "snapshot",
		userEntryId,
		prompt,
		cwd,
		timestamp: new Date().toISOString(),
		files,
		...(git ? { git } : {}),
	};
}
