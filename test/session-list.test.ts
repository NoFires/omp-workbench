import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { loadCursor, preferredPath, saveCursor, sessionLayout } from "../src/session-list.ts";

const rows = ["a", "b", "c", "d"].map((id, i) => ({
	id, path: `/sessions/${id}`, title: "private title", firstMessage: "private prompt", cwd: i === 0 ? "/old" : "/here",
	status: i === 2 ? "interrupted" : "complete", size: 1, messageCount: 2, created: new Date(0), modified: new Date(1), allMessagesText: "",
} as const));

it("keeps folded workspaces reachable with one stop, independently of pinned and state groups", () => {
	const pins = new Set(["d"]);
	const folded = new Set(["dir:/here"]);
	const layout = sessionLayout(rows, pins, "directory", "/here", undefined, folded);
	assert.deepEqual(layout.order.map(row => row.id), ["d", "b", "a"]);
	const here = layout.positions.get("/sessions/b")!;
	assert.equal(layout.rows[here.line]?.kind, "header");
	assert.equal(here.folded, true);
	assert.equal(layout.positions.has("/sessions/c"), false);
	const expanded = sessionLayout(rows, pins, "directory", "/here", undefined, new Set());
	assert.deepEqual(expanded.order.map(row => row.id), ["d", "b", "c", "a"]);
	assert.equal(expanded.rows[expanded.positions.get("/sessions/c")!.line]?.kind, "session");
	const byState = sessionLayout(rows, pins, "state", "/here", "/sessions/b", folded);
	assert.deepEqual(byState.order.map(row => row.id), ["d", "b", "c", "a"]);
	assert.equal(byState.positions.get("/sessions/b")?.key, "Working");
	assert.equal(byState.positions.get("/sessions/c")?.key, "Stopped");
});

it("restores the selected row, falls back to its workspace then the open file, and stores no message text", async () => {
	const dir = await mkdtemp(join(tmpdir(), "workbench-nav-"));
	try {
		assert.equal(await loadCursor(dir), undefined);
		await saveCursor(dir, rows[2]);
		const cursor = await loadCursor(dir);
		assert.equal(preferredPath(rows, cursor, rows[0].path), rows[2].path);
		assert.equal(preferredPath(rows.slice(0, 2), cursor, rows[0].path), rows[1].path);
		assert.equal(preferredPath(rows, { id: "missing", cwd: "/gone" }, rows[3].path), rows[3].path);
		const file = join(dir, "workbench-selection.json");
		assert.doesNotMatch(await readFile(file, "utf8"), /private/);
		await writeFile(file, "{");
		assert.equal(await loadCursor(dir), undefined);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
});
