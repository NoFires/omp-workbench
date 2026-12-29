import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ARCHIVE_HISTORY_FILE,
	type ArchivedSessionMeta,
	archiveLimit,
	archiveSessionWithBackup,
	loadArchiveHistory,
	restoreSessionFromArchive,
} from "../src/archive-store.ts";

const tempDirs: string[] = [];
const originalLimit = process.env.OMP_WORKBENCH_ARCHIVE_LIMIT;
const run = promisify(execFile);

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-archive-test-"));
	tempDirs.push(dir);
	return dir;
}

function makeMeta(sessionsDir: string, id: string, archivedAt: number): ArchivedSessionMeta {
	return {
		id,
		path: join(sessionsDir, `${id}.jsonl`),
		cwd: "/tmp/project",
		title: `Session ${id}`,
		firstMessage: `Hello from ${id}`,
		status: "complete",
		modifiedMs: archivedAt - 10_000,
		archivedAt,
	};
}

afterEach(async () => {
	if (originalLimit === undefined) delete process.env.OMP_WORKBENCH_ARCHIVE_LIMIT;
	else process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = originalLimit;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("archive-store", () => {
	it("backs up session jsonl and sidecar directory and records history", async () => {
		const root = await makeTempDir();
		const sessionsDir = join(root, "sessions");
		const archivedDir = join(root, "archived");
		await mkdir(join(sessionsDir, "s1"), { recursive: true });
		await writeFile(join(sessionsDir, "s1.jsonl"), '{"type":"session"}\n', "utf8");
		await writeFile(join(sessionsDir, "s1", "artifact.txt"), "data", "utf8");

		const meta = makeMeta(sessionsDir, "s1", 1000);
		await archiveSessionWithBackup(archivedDir, meta, async () => {
			assert.deepEqual(await loadArchiveHistory(archivedDir), [meta]);
			assert.equal(await readFile(join(archivedDir, "s1", "artifact.txt"), "utf8"), "data");
			await rm(sessionsDir, { recursive: true });
		});

		assert.equal(await readFile(join(archivedDir, "s1.jsonl"), "utf8"), '{"type":"session"}\n');
		assert.equal(await readFile(join(archivedDir, "s1", "artifact.txt"), "utf8"), "data");
		const history = await loadArchiveHistory(archivedDir);
		assert.deepEqual(history, [meta]);
	});

	it("filters out entries whose backup files are missing and preserves LIFO stack order", async () => {
		const root = await makeTempDir();
		const sessionsDir = join(root, "sessions");
		const archivedDir = join(root, "archived");
		await mkdir(archivedDir, { recursive: true });

		const m1 = makeMeta(sessionsDir, "s1", 100);
		const m2 = makeMeta(sessionsDir, "s2", 200);
		const m3 = makeMeta(sessionsDir, "s3", 300);
		await writeFile(join(archivedDir, "s1.jsonl"), "1", "utf8");
		await writeFile(join(archivedDir, "s3.jsonl"), "3", "utf8");
		await writeFile(join(archivedDir, ARCHIVE_HISTORY_FILE), JSON.stringify([m1, m2, m3]));

		const history = await loadArchiveHistory(archivedDir);
		assert.deepEqual(
			history.map(item => item.id),
			["s1", "s3"],
		);
	});

	it("restores jsonl and sidecar directory, cleans backups, and updates history", async () => {
		const root = await makeTempDir();
		const sessionsDir = join(root, "sessions");
		const archivedDir = join(root, "archived");
		await mkdir(join(sessionsDir, "s1"), { recursive: true });
		const meta = makeMeta(sessionsDir, "s1", 500);
		await writeFile(meta.path, '{"restored":true}\n', "utf8");
		await writeFile(join(sessionsDir, "s1", "note.md"), "hello", "utf8");

		await archiveSessionWithBackup(archivedDir, meta, () => rm(sessionsDir, { recursive: true }));

		const result = await restoreSessionFromArchive(archivedDir, meta);
		assert.deepEqual(result, { ok: true });
		assert.equal(await readFile(meta.path, "utf8"), '{"restored":true}\n');
		assert.equal(await readFile(join(sessionsDir, "s1", "note.md"), "utf8"), "hello");
		await assert.rejects(stat(join(archivedDir, "s1.jsonl")));
		await assert.rejects(stat(join(archivedDir, "s1")));
		assert.deepEqual(await loadArchiveHistory(archivedDir), []);
	});

	it("returns error and cleans history when backup file is gone during restore", async () => {
		const root = await makeTempDir();
		const sessionsDir = join(root, "sessions");
		const archivedDir = join(root, "archived");
		const meta = makeMeta(sessionsDir, "missing", 500);
		await mkdir(archivedDir);
		await writeFile(join(archivedDir, ARCHIVE_HISTORY_FILE), JSON.stringify([meta]));

		const result = await restoreSessionFromArchive(archivedDir, meta);
		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /gone/);
		const raw = JSON.parse(await readFile(join(archivedDir, ARCHIVE_HISTORY_FILE), "utf8"));
		assert.deepEqual(raw, []);
	});

	it("only accepts positive safe decimal limits", () => {
		delete process.env.OMP_WORKBENCH_ARCHIVE_LIMIT;
		assert.equal(archiveLimit(), 20);
		for (const input of ["", "-1", "0", "2.5", "3x", "1e2", "9007199254740992"]) {
			process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = input;
			assert.equal(archiveLimit(), 20);
		}
		process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = " 45 ";
		assert.equal(archiveLimit(), 45);
	});

	it("keeps prior history through a failed drop, then evicts only after a successful archive", async () => {
		process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = "1";
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const first = makeMeta(root, "first", 1);
		const second = makeMeta(root, "second", 2);
		const third = makeMeta(root, "third", 3);
		for (const meta of [first, second, third]) await writeFile(meta.path, meta.id);
		await mkdir(join(root, first.id));
		await archiveSessionWithBackup(dir, first, async () => {
			await rm(first.path);
			await rm(join(root, first.id), { recursive: true });
		});
		await assert.rejects(archiveSessionWithBackup(dir, second, async () => {
			await rm(second.path);
			throw new Error("index failure");
		}), /index failure/);
		assert.deepEqual(await loadArchiveHistory(dir), [first, second]);
		assert.equal(await readFile(join(dir, "second.jsonl"), "utf8"), "second");
		await archiveSessionWithBackup(dir, third, async () => {
			assert.equal(await readFile(join(dir, "first.jsonl"), "utf8"), "first");
			await rm(third.path);
		});
		assert.deepEqual(await loadArchiveHistory(dir), [third]);
		assert.deepEqual((await readdir(dir)).sort(), [ARCHIVE_HISTORY_FILE, "third.jsonl"]);
	});

	it("can restore a partial drop without overwriting the surviving artifacts", async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "partial", 1);
		const artifacts = join(root, meta.id);
		await mkdir(artifacts);
		await writeFile(join(artifacts, "note"), "survives");
		await writeFile(meta.path, "session");
		const inode = (await stat(artifacts)).ino;
		await assert.rejects(archiveSessionWithBackup(dir, meta, async () => {
			await rm(meta.path);
			throw new Error("sidecar removal failed");
		}), /sidecar removal/);
		assert.deepEqual(await restoreSessionFromArchive(dir, meta), { ok: true });
		assert.equal(await readFile(meta.path, "utf8"), "session");
		assert.equal((await stat(artifacts)).ino, inode);
		assert.deepEqual(await loadArchiveHistory(dir), []);
	});

	it("retries an unchanged archive, deduplicates and refuses stale or repeated undo", async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "retry", 1);
		const retry = { ...meta, archivedAt: 2 };
		await writeFile(meta.path, "original");
		await assert.rejects(archiveSessionWithBackup(dir, meta, async () => {
			throw new Error("drop refused");
		}), /drop refused/);
		await writeFile(meta.path, "changed");
		await assert.rejects(archiveSessionWithBackup(dir, retry, () => rm(meta.path)), /exists/);
		assert.equal(await readFile(meta.path, "utf8"), "changed");
		assert.equal(await readFile(join(dir, "retry.jsonl"), "utf8"), "original");
		await writeFile(meta.path, "original");
		await archiveSessionWithBackup(dir, retry, () => rm(meta.path));
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		assert.deepEqual(await loadArchiveHistory(dir), [retry]);
		assert.deepEqual(await restoreSessionFromArchive(dir, retry), { ok: true });
		await writeFile(meta.path, "new session");
		assert.equal((await restoreSessionFromArchive(dir, retry)).ok, false);
		assert.equal(await readFile(meta.path, "utf8"), "new session");
	});

	it("rejects invalid paths, dangling sidecars and malformed history before drop", async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "invalid", 1);
		await writeFile(meta.path, "keep");
		const drop = () => rm(meta.path);
		await assert.rejects(archiveSessionWithBackup(dir, { ...meta, id: "../escape" }, drop));
		await symlink(join(root, "missing"), join(root, meta.id), "dir");
		await assert.rejects(archiveSessionWithBackup(dir, meta, drop), /sidecar/);
		await rm(join(root, meta.id));
		await writeFile(join(dir, ARCHIVE_HISTORY_FILE), "[broken");
		await assert.rejects(archiveSessionWithBackup(dir, meta, drop), SyntaxError);
		assert.equal(await readFile(join(dir, ARCHIVE_HISTORY_FILE), "utf8"), "[broken");
		assert.deepEqual(await readdir(dir), [ARCHIVE_HISTORY_FILE]);
		assert.equal(await readFile(meta.path, "utf8"), "keep");
	});

	it("never evicts a shared payload from ambiguous old history", async () => {
		process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = "1";
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "shared", 1);
		await mkdir(dir);
		await writeFile(meta.path, "original");
		await writeFile(join(dir, "shared.jsonl"), "original");
		const history = JSON.stringify([meta, { ...meta, archivedAt: 2 }]);
		await writeFile(join(dir, ARCHIVE_HISTORY_FILE), history);
		await assert.rejects(archiveSessionWithBackup(dir, meta, () => rm(meta.path)), /Duplicate/);
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		assert.equal(await readFile(join(dir, ARCHIVE_HISTORY_FILE), "utf8"), history);
		assert.equal(await readFile(join(dir, "shared.jsonl"), "utf8"), "original");
		assert.equal(await readFile(meta.path, "utf8"), "original");
	});

	it("does not publish either half on a nested sidecar copy failure", { skip: process.platform === "win32" }, async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "fifo", 1);
		await writeFile(meta.path, "keep");
		const sidecar = join(root, meta.id);
		await mkdir(sidecar);
		await run("mkfifo", [join(sidecar, "pipe")]);
		await assert.rejects(archiveSessionWithBackup(dir, meta, () => rm(meta.path)));
		assert.equal(await readFile(meta.path, "utf8"), "keep");
		assert.deepEqual(await readdir(dir), []);
		await rm(join(sidecar, "pipe"));
		await archiveSessionWithBackup(dir, meta, async () => {
			await rm(meta.path);
			await rm(sidecar, { recursive: true });
		});
		await run("mkfifo", [join(dir, meta.id, "pipe")]);
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		assert.deepEqual(await readdir(root), ["archive"]);
		assert.deepEqual(await loadArchiveHistory(dir), [meta]);
		assert.equal(await readFile(join(dir, "fifo.jsonl"), "utf8"), "keep");
	});

	it("refuses to merge or overwrite unrelated files at either end", async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "conflict", 1);
		const backup = join(dir, "conflict.jsonl");
		const sidecar = join(root, meta.id);
		await mkdir(dir);
		await writeFile(backup, "orphan");
		await writeFile(meta.path, "original");
		await assert.rejects(archiveSessionWithBackup(dir, meta, () => rm(meta.path)), /exists/);
		assert.equal(await readFile(backup, "utf8"), "orphan");
		await rm(backup);
		await mkdir(sidecar);
		await writeFile(join(sidecar, "note"), "original");
		await archiveSessionWithBackup(dir, meta, async () => {
			await rm(meta.path);
			await rm(sidecar, { recursive: true });
		});
		await writeFile(meta.path, "new");
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		assert.equal(await readFile(meta.path, "utf8"), "new");
		await rm(meta.path);
		await mkdir(sidecar);
		await writeFile(join(sidecar, "note"), "unrelated");
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		assert.equal(await readFile(join(sidecar, "note"), "utf8"), "unrelated");
		await rm(sidecar, { recursive: true });
		await rename(join(dir, meta.id), join(dir, "moved"));
		assert.equal((await restoreSessionFromArchive(dir, meta)).ok, false);
		await assert.rejects(stat(meta.path), { code: "ENOENT" });
		assert.deepEqual(await loadArchiveHistory(dir), [meta]);
		assert.equal(await readFile(backup, "utf8"), "original");
	});

	it("restores legacy archives with optional sidecars", async () => {
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const meta = makeMeta(root, "legacy", 1);
		await mkdir(join(dir, meta.id), { recursive: true });
		await writeFile(join(dir, "legacy.jsonl"), "legacy session");
		await writeFile(join(dir, meta.id, "artifact"), "legacy artifact");
		await writeFile(join(dir, ARCHIVE_HISTORY_FILE), JSON.stringify([meta]));
		assert.deepEqual(await restoreSessionFromArchive(dir, meta), { ok: true });
		assert.equal(await readFile(join(root, meta.id, "artifact"), "utf8"), "legacy artifact");
		assert.deepEqual(await loadArchiveHistory(dir), []);
	});

	it("serializes independent writers and concurrent restores across the same directory", async () => {
		process.env.OMP_WORKBENCH_ARCHIVE_LIMIT = "4";
		const root = await makeTempDir();
		const dir = join(root, "archive");
		const entries = [makeMeta(root, "a", 1), makeMeta(root, "b", 2), makeMeta(root, "c", 3)];
		const store = new URL("../src/archive-store.ts", import.meta.url);
		await Promise.all(entries.map(async meta => {
			await writeFile(meta.path, meta.id);
			await run(process.execPath, ["--input-type=module", "-e", `
				import { archiveSessionWithBackup } from ${JSON.stringify(store.href)};
				import { rm } from "node:fs/promises";
				const meta = JSON.parse(process.argv[2]);
				await archiveSessionWithBackup(process.argv[1], meta, () => rm(meta.path));
			`, dir, JSON.stringify(meta)]);
		}));
		assert.deepEqual((await loadArchiveHistory(dir)).sort((a, b) => a.archivedAt - b.archivedAt), entries);
		const results = await Promise.all([...entries, entries[0]!].map(meta => restoreSessionFromArchive(dir, meta)));
		assert.equal(results.filter(result => result.ok).length, entries.length);
		for (const meta of entries) assert.equal(await readFile(meta.path, "utf8"), meta.id);
		assert.deepEqual(await loadArchiveHistory(dir), []);
	});
});
