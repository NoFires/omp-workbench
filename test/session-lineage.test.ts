import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readSessionHeader, resolveContinuations, visibleSessions } from "../src/session-lineage.ts";

const tempDirs: string[] = [];

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

async function root(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-wb-lineage-"));
	tempDirs.push(dir);
	return dir;
}

/** Write a session file: a leading title record, then the session header, then a payload line. */
async function session(
	dir: string,
	name: string,
	header: Record<string, unknown>,
	payload = 4000,
): Promise<string> {
	const path = join(dir, `${name}.jsonl`);
	const lines = [
		JSON.stringify({ type: "title", v: 1, title: "t", pad: " ".repeat(120) }),
		JSON.stringify({ type: "session", version: 3, id: name, ...header }),
		JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "hi" } }),
		JSON.stringify({ type: "filler", text: "x".repeat(payload) }),
	];
	await writeFile(path, `${lines.join("\n")}\n`, "utf8");
	return path;
}

describe("readSessionHeader", () => {
	it("finds the session record after a padded title line and reads lineage fields", async () => {
		const dir = await root();
		const path = await session(dir, "child", {
			cwd: "/w",
			timestamp: "2026-12-14T07:44:14.732Z",
			continuationOf: "parent",
			parentSession: "parent",
		});
		assert.deepEqual(await readSessionHeader(path), {
			id: "child",
			continuationOf: "parent",
			timestamp: "2026-12-14T07:44:14.732Z",
		});
	});

	it("returns undefined for a missing or headerless file", async () => {
		const dir = await root();
		assert.equal(await readSessionHeader(join(dir, "nope.jsonl")), undefined);
		const path = join(dir, "plain.jsonl");
		await writeFile(path, '{"type":"title"}\n', "utf8");
		assert.equal(await readSessionHeader(path), undefined);
	});
});

describe("resolveContinuations", () => {
	it("maps every superseded copy to the newest file of the chain", async () => {
		const dir = await root();
		const a = await session(dir, "a", { timestamp: "2026-11-19T06:56:41.391Z" });
		const b = await session(dir, "b", { timestamp: "2026-12-14T07:43:25.109Z", continuationOf: "a" });
		const c = await session(dir, "c", { timestamp: "2026-12-14T07:44:14.732Z", continuationOf: "a" });
		const continuations = await resolveContinuations([
			{ path: a, id: "a" },
			{ path: b, id: "b" },
			{ path: c, id: "c" },
		]);
		assert.deepEqual([...continuations], [
			[a, c],
			[b, c],
		]);
	});

	it("uses the host's scanned headers even when the file is not readable from the extension", async () => {
		const rows = [
			{ path: "/virtual/a", id: "a", continuationOf: undefined },
			{ path: "/virtual/b", id: "b", continuationOf: "a", created: new Date(1000) },
			{ path: "/virtual/c", id: "c", continuationOf: "a", created: new Date(2000) },
		];
		assert.deepEqual([...await resolveContinuations(rows)], [["/virtual/a", "/virtual/c"], ["/virtual/b", "/virtual/c"]]);
	});

	it("invalidates an older picker's cached lineage on rewrite or replacement", async () => {
		const dir = await root();
		const a = await session(dir, "a", {});
		const b = await session(dir, "b", { continuationOf: "a", timestamp: "2026-12-01" });
		const rows = [{ path: a, id: "a", size: 1, modified: new Date(1) }, { path: b, id: "b", size: 1, modified: new Date(1) }];
		assert.equal((await resolveContinuations(rows)).get(a), b);
		await session(dir, "b", { parentSession: "a" });
		rows[1].modified = new Date(2);
		assert.equal((await resolveContinuations(rows)).size, 0);
		await session(dir, "b", { continuationOf: "a", timestamp: "2026-12-01" });
		rows[1].size++;
		assert.equal((await resolveContinuations(rows)).get(a), b);
	});

	it("leaves deliberate forks (parentSession without continuationOf) alone", async () => {
		const dir = await root();
		const a = await session(dir, "a", { timestamp: "2026-11-19T06:56:41.391Z" });
		const fork = await session(dir, "fork", {
			timestamp: "2026-12-14T07:43:25.109Z",
			parentSession: "a",
			forkTrigger: "rewind",
		});
		const continuations = await resolveContinuations([
			{ path: a, id: "a" },
			{ path: fork, id: "fork" },
		]);
		assert.equal(continuations.size, 0);
	});

	it("ignores continuations whose parent is not in the listing and survives cycles", async () => {
		const dir = await root();
		const orphan = await session(dir, "orphan", { timestamp: "2026-12-01T00:00:00.000Z", continuationOf: "gone" });
		assert.equal((await resolveContinuations([{ path: orphan, id: "orphan" }])).size, 0);

		const a = await session(dir, "a", { timestamp: "2026-12-01T00:00:00.000Z", continuationOf: "b" });
		const b = await session(dir, "b", { timestamp: "2026-12-02T00:00:00.000Z", continuationOf: "a" });
		const cyclic = await resolveContinuations([
			{ path: a, id: "a" },
			{ path: b, id: "b" },
		]);
		// b is newer, so a is superseded; no infinite walk.
		assert.deepEqual([...cyclic], [[a, b]]);
	});
});

describe("visibleSessions", () => {
	it("hides superseded copies but keeps the open session's own row", () => {
		const sessions = [
			{ path: "/s/a", id: "a" },
			{ path: "/s/b", id: "b" },
			{ path: "/s/c", id: "c" },
		];
		const continuations = new Map([
			["/s/a", "/s/c"],
			["/s/b", "/s/c"],
		]);
		assert.deepEqual(
			visibleSessions(sessions, continuations, "/s/c").map(s => s.id),
			["c"],
		);
		assert.deepEqual(
			visibleSessions(sessions, continuations, "/s/a").map(s => s.id),
			["a", "c"],
		);
		assert.deepEqual(
			visibleSessions(sessions, new Map(), "/s/a").map(s => s.id),
			["a", "b", "c"],
		);
	});
});
