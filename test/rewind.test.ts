import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import {
	CheckpointHistory,
	DiffCache,
	captureTrackedFiles,
	createSnapshotRecord,
	getCheckpointDiff,
	getTurnDiff,
	resolveBackupPath,
	restoreCheckpoint,
} from "../src/rewind/file-history.ts";
import { buildRestoreActions } from "../src/rewind/restore-actions.ts";

async function fixture(t: TestContext) {
	const dir = await mkdtemp(join(tmpdir(), "omp-rewind-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = (name: string) => join(dir, name);
	const history = new CheckpointHistory();
	async function capture(id: string, names: string[]) {
		const { files, errors } = await captureTrackedFiles(names, dir, dir, "test", history.latest()?.files);
		assert.deepEqual(errors, []);
		history.apply(createSnapshotRecord(id, id, dir, files));
		return history.get(id)!;
	}
	return { history, dir, path, capture };
}

it("keeps mixed additions, deletions and same-size edits in tracking order across cached previews", async t => {
	const { history, dir, path, capture } = await fixture(t);
	await writeFile(path("edited"), "one\ntwo\n");
	await writeFile(path("removed"), "gone\nforever\n");
	await writeFile(path("stable"), "unchanged\n");
	const first = await capture("first", ["edited", "removed", "stable", "new"]);
	const shared = await capture("shared", ["edited", "removed", "stable", "new", "later"]);
	await writeFile(path("edited"), "one\nsix\n");
	await unlink(path("removed"));
	await writeFile(path("new"), "new\nlines\n");
	await writeFile(path("later"), "");
	const cache = new DiffCache();
	const expected = {
		changedFiles: ["edited", "removed", "new", "later"].map(path),
		additions: 3, deletions: 3, errors: [],
	};
	assert.deepEqual(await getCheckpointDiff(history, first, dir, cache), expected);
	assert.deepEqual(await getCheckpointDiff(history, shared, dir, cache), expected);
	const changed = await capture("changed", ["edited", "removed", "stable", "new", "later"]);
	assert.deepEqual(await getCheckpointDiff(history, changed, dir, cache), {
		changedFiles: [], additions: 0, deletions: 0, errors: [],
	});
	assert.deepEqual(await getCheckpointDiff(history, first, dir, cache), expected);
	await writeFile(path("replacement"), "one\ntwo\n");
	await rename(path("replacement"), path("edited"));
	assert.deepEqual(await getCheckpointDiff(history, shared, dir, cache), {
		changedFiles: ["removed", "new", "later"].map(path), additions: 2, deletions: 2, errors: [],
	});
});

it("does not attribute later edits to earlier questions, but rewinds all changes since a question", async t => {
	const { history, dir, path, capture } = await fixture(t);
	const question = await capture("question", []);
	const edit = await capture("edit", ["config.yml"]);
	await writeFile(path("config.yml"), "new\n");
	const review = await capture("review", ["config.yml"]);
	const next = await capture("next", ["config.yml", "feature.ts"]);
	await writeFile(path("feature.ts"), "feature\n");
	const cache = new DiffCache();
	const empty = { changedFiles: [], additions: 0, deletions: 0, errors: [] };
	assert.deepEqual(await getTurnDiff(question, edit, dir, cache), empty);
	assert.deepEqual(await getTurnDiff(edit, review, dir, cache), {
		changedFiles: [path("config.yml")], additions: 1, deletions: 0, errors: [],
	});
	assert.deepEqual(await getTurnDiff(review, next, dir, cache), empty);
	assert.deepEqual(await getTurnDiff(next, undefined, dir, cache), {
		changedFiles: [path("feature.ts")], additions: 1, deletions: 0, errors: [],
	});
	const comparison = new DiffCache();
	const rewind = await getCheckpointDiff(history, question, dir, comparison);
	assert.deepEqual(rewind.changedFiles, [path("config.yml"), path("feature.ts")]);
	const restored = await restoreCheckpoint(history, question, dir, comparison);
	assert.deepEqual(restored.changedFiles, rewind.changedFiles);
	assert.equal(restored.cancel, false);
});

it("shows edits and deletions even if a later turn reverts them, including external files", async t => {
	const { history, dir, path, capture } = await fixture(t);
	const edited = path("external.ts");
	const deleted = path("removed");
	await writeFile(edited, "before\n");
	await writeFile(deleted, "one\ntwo\n");
	const start = await capture("edit", [edited, deleted]);
	await writeFile(edited, "after\n");
	await unlink(deleted);
	const revert = await capture("revert", [edited, deleted]);
	await writeFile(edited, "before\n");
	await writeFile(deleted, "one\ntwo\n");
	const preview = await getTurnDiff(start, revert, dir);
	assert.deepEqual(preview, { changedFiles: [edited, deleted], additions: 1, deletions: 3, errors: [] });
	assert.deepEqual((await getCheckpointDiff(history, start, dir)).changedFiles, []);
	await unlink(resolveBackupPath(dir, revert.files[edited]!)!);
	const incomplete = await getTurnDiff(start, revert, dir);
	assert.deepEqual(incomplete.changedFiles, [deleted]);
	assert.equal(incomplete.errors[0]?.path, edited);
	assert.match(incomplete.errors[0]!.error, /missing checkpoint backup/i);
});

it("does not compare unrelated relative paths across workspaces or count missing captures as deletes", async t => {
	const { dir, capture } = await fixture(t);
	const before = await capture("before", ["same.ts"]);
	const other = { ...before, cwd: join(dir, "other") };
	const diff = await getTurnDiff(before, other, dir);
	assert.equal(diff.errors.length, 1);
	assert.deepEqual(diff.changedFiles, []);
	assert.equal(diff.deletions, 0);
});

it("invalidates a same-size backup replacement and reports a missing backup, not a clean preview", async t => {
	const { history, dir, path, capture } = await fixture(t);
	await writeFile(path("code"), "old\n");
	const checkpoint = await capture("first", ["code"]);
	const backup = resolveBackupPath(dir, checkpoint.files.code!)!;
	const cache = new DiffCache();
	assert.deepEqual((await getCheckpointDiff(history, checkpoint, dir, cache)).changedFiles, []);
	await writeFile(path("replacement"), "new\n");
	await rename(path("replacement"), backup);
	assert.deepEqual(await getCheckpointDiff(history, checkpoint, dir, cache), {
		changedFiles: [path("code")], additions: 1, deletions: 1, errors: [],
	});
	await unlink(backup);
	const diff = await getCheckpointDiff(history, checkpoint, dir, cache);
	assert.equal(diff.errors[0]?.path, path("code"));
	assert.match(diff.errors[0]!.error, /missing checkpoint backup/i);
	const actions = buildRestoreActions(diff.changedFiles.length, { kind: "amended-commit" }, diff.errors.length > 0);
	assert.equal(actions[0]?.cancel, true);
	assert.equal(actions.some(action => action.resetGit || action.restoreCode), false);
	assert.ok(actions.some(action => action.restoreConversation));
});

it("preflights even matching backups before a reset or deleting any file", async t => {
	const { history, dir, path, capture } = await fixture(t);
	await writeFile(path("matching"), "unchanged\n");
	const checkpoint = await capture("first", ["new", "matching"]);
	await writeFile(path("new"), "must survive\n");
	const comparison = new DiffCache();
	const diff = await getCheckpointDiff(history, checkpoint, dir, comparison);
	assert.deepEqual(diff.changedFiles, [path("new")]);
	await unlink(resolveBackupPath(dir, checkpoint.files.matching!)!);
	const result = await restoreCheckpoint(history, checkpoint, dir, comparison, async () => {
		assert.fail("must not reach the reset step with an absent backup");
	});
	assert.equal(result.cancel, true);
	assert.equal(result.errors[0]?.path, path("matching"));
	assert.match(result.errors[0]!.error, /missing checkpoint backup/i);
	assert.deepEqual(result.changedFiles, []);
	assert.equal(await readFile(path("new"), "utf8"), "must survive\n");
});

it("cancels an in-flight preview without publishing a partial diff or poisoning the next row", async t => {
	const { history, dir, path, capture } = await fixture(t);
	const checkpoint = await capture("first", ["a", "b", "c", "d", "e"]);
	await writeFile(path("e"), "last file\n");
	const cache = new DiffCache();
	const controller = new AbortController();
	const pending = getCheckpointDiff(history, checkpoint, dir, cache, controller.signal);
	controller.abort();
	await assert.rejects(pending, { name: "AbortError" });
	assert.deepEqual(await getCheckpointDiff(history, checkpoint, dir, cache), {
		changedFiles: [path("e")], additions: 1, deletions: 0, errors: [],
	});
});

it("does not apply a stale restore decision after a same-size external edit", async t => {
	const { history, dir, path, capture } = await fixture(t);
	await writeFile(path("code"), "old");
	const checkpoint = await capture("first", ["code"]);
	await writeFile(path("code"), "new");
	const comparison = new DiffCache();
	await getCheckpointDiff(history, checkpoint, dir, comparison);
	await writeFile(path("replacement"), "now");
	await rename(path("replacement"), path("code"));
	const result = await restoreCheckpoint(history, checkpoint, dir, comparison);
	assert.equal(result.cancel, true);
	assert.equal(await readFile(path("code"), "utf8"), "now");
	const fresh = new DiffCache();
	await getCheckpointDiff(history, checkpoint, dir, fresh);
	const restored = await restoreCheckpoint(history, checkpoint, dir, fresh);
	assert.equal(restored.cancel, false);
	assert.equal(await readFile(path("code"), "utf8"), "old");
});

it("cancels conversation rewind and reports successful files on a partial restore", async t => {
	const { history, dir, path, capture } = await fixture(t);
	const checkpoint = await capture("first", ["created", "directory"]);
	await writeFile(path("created"), "new file");
	await mkdir(path("directory"));
	const result = await restoreCheckpoint(history, checkpoint, dir);
	assert.equal(result.cancel, true);
	assert.deepEqual(result.changedFiles, [path("created")]);
	assert.equal(result.errors[0]?.path, path("directory"));
	await assert.rejects(readFile(path("created")), { code: "ENOENT" });
});
