import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { isProtectedPath } from "../src/policy.ts";
import { captureTrackedFiles, countLineChanges } from "../src/rewind/file-history.ts";
import { toolInputPaths } from "../src/rewind/tool-input-paths.ts";
import { toolPaths } from "../src/tool-input.ts";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-wb-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) await rm(dir, { recursive: true, force: true });
	}
});

describe("toolPaths and toolInputPaths", () => {
	it("extracts sloppy-mode @@:open paths including quoted names and multi-file edits", () => {
		const input = [
			"@@:open src/a.ts",
			"@@:find",
			"const x = 1;",
			"\\@@:open ignored.ts",
			"@@:rep",
			"const x = 2;",
			'@@:open "dir with spaces/b.ts"',
			"@@:find",
			"old",
			"@@:rep",
			"new",
		].join("\n");

		assert.deepEqual(toolPaths({ toolName: "edit", toolCallId: "1", input: { input } }), [
			"src/a.ts",
			"dir with spaces/b.ts",
		]);
		assert.deepEqual(toolInputPaths("edit", { input }), ["src/a.ts", "dir with spaces/b.ts"]);
	});

	it("extracts hashline, apply_patch, magic, replace, write, and ast_edit paths", () => {
		const hashline = "[src/foo.ts#1A2B]\nPUT 1.=1:\n+x\nMV src/bar.ts\n";
		assert.deepEqual(toolPaths({ toolName: "edit", toolCallId: "1", input: { input: hashline } }), [
			"src/foo.ts",
			"src/bar.ts",
		]);

		const patch = "*** Begin Patch\n*** Update File: a.ts\n*** Move to: b.ts\n*** Add File: c.ts\n*** End Patch\n";
		assert.deepEqual(toolPaths({ toolName: "apply_patch", toolCallId: "2", input: { input: patch } }), [
			"a.ts",
			"c.ts",
			"b.ts",
		]);
		assert.deepEqual(toolInputPaths("apply_patch", { input: patch }), ["a.ts", "c.ts", "b.ts"]);

		const magic = "# src/first.ts\n- change x\n```md\n# not-a-file.ts\n```\n# src/second.ts\n- change y\n";
		assert.deepEqual(toolPaths({ toolName: "edit", toolCallId: "3", input: { input: magic } }), [
			"src/first.ts",
			"src/second.ts",
		]);

		assert.deepEqual(
			toolPaths({ toolName: "ast_edit", toolCallId: "4", input: { paths: ["src/a.ts", "src/b.ts"] } }),
			["src/a.ts", "src/b.ts"],
		);
		assert.deepEqual(toolInputPaths("ast_edit", { paths: ["src/a.ts"] }), []);
	});
});

describe("isProtectedPath", () => {
	const cwd = "/work/proj";
	const home = homedir();

	it("blocks omp credential stores, ssh/kube/docker secrets, and private keys", () => {
		assert.equal(isProtectedPath("~/.omp/agent/agent.db", cwd), true);
		assert.equal(isProtectedPath(join(home, ".omp", "agent", "agent.db-wal"), cwd), true);
		assert.equal(isProtectedPath("~/.omp/agent/secrets.yml", cwd), true);
		assert.equal(isProtectedPath("~/.omp/agent/secret-placeholder.key", cwd), true);
		assert.equal(isProtectedPath("~/.omp/agent/auth.json", cwd), true);
		assert.equal(isProtectedPath("~/.kube/config", cwd), true);
		assert.equal(isProtectedPath("~/.docker/config.json", cwd), true);
		assert.equal(isProtectedPath("keys/id_ecdsa", cwd), true);
		assert.equal(isProtectedPath(".env.production", cwd), true);
	});

	it("allows regular files and env templates", () => {
		assert.equal(isProtectedPath(".env.example", cwd), false);
		assert.equal(isProtectedPath("src/index.ts", cwd), false);
		assert.equal(isProtectedPath("~/.omp/agent/omp-workbench/src/policy.ts", cwd), false);
	});
});

describe("rewind file-history optimizations", () => {
	it("reuses the previous FileVersion when a tracked file is unchanged", async () => {
		const root = await makeTempDir();
		const cwd = join(root, "repo");
		const agentDir = join(root, "agent");
		const storeId = "session-dedup";
		await mkdir(cwd, { recursive: true });
		await writeFile(join(cwd, "a.ts"), "const a = 1;\n", "utf8");
		await writeFile(join(cwd, "b.ts"), "const b = 1;\n", "utf8");

		const first = await captureTrackedFiles(["a.ts", "b.ts"], cwd, agentDir, storeId);
		assert.equal(first.errors.length, 0);
		const dir = join(agentDir, "file-history", storeId);
		assert.equal((await readdir(dir)).length, 2);

		// Modify only b.ts; a.ts must reuse its backup instead of copying again.
		await writeFile(join(cwd, "b.ts"), "const b = 2;\n", "utf8");
		const second = await captureTrackedFiles(["a.ts", "b.ts"], cwd, agentDir, storeId, first.files);
		assert.equal(second.errors.length, 0);
		assert.equal(second.files["a.ts"]?.backupFileName, first.files["a.ts"]?.backupFileName);
		assert.notEqual(second.files["b.ts"]?.backupFileName, first.files["b.ts"]?.backupFileName);
		assert.equal((await readdir(dir)).length, 3);
	});

	it("computes exact counts on large files with small edits and stays bounded on huge rewrites", () => {
		const baseLines = Array.from({ length: 4000 }, (_, i) => `line ${i}`);
		const edited = [...baseLines];
		edited.splice(2000, 2, "changed A", "changed B", "changed C");
		assert.deepEqual(countLineChanges(`${baseLines.join("\n")}\n`, `${edited.join("\n")}\n`), {
			additions: 3,
			deletions: 2,
		});

		// Huge completely-different rewrite exceeds MAX_DIFF_DISTANCE and falls back quickly.
		const a = Array.from({ length: 2500 }, (_, i) => `old ${i}`).join("\n");
		const b = Array.from({ length: 2600 }, (_, i) => `new ${i}`).join("\n");
		assert.deepEqual(countLineChanges(a, b), { additions: 2600, deletions: 2500 });
	});
});
