import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { insideTrusted, loadAutoConfig } from "../src/auto-config.ts";

describe("loadAutoConfig", () => {
	it("returns empty config without error when file is missing", () => {
		const missing = join(tmpdir(), `missing-auto-mode-${Date.now()}.json`);
		const cfg = loadAutoConfig(missing);
		assert.deepEqual(cfg.trustedPaths, []);
		assert.deepEqual(cfg.trustedSshHosts, []);
		assert.equal(cfg.notes, "");
		assert.equal(cfg.error, undefined);
	});

	it("expands ~, drops relative/root/homedir paths, and reports malformed JSON", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-auto-cfg-"));
		try {
			const file = join(dir, "auto-mode.json");
			writeFileSync(
				file,
				JSON.stringify({
					trustedPaths: ["~/.omp/agent/omp-workbench", "relative/dir", "/", "~", "~/"],
					trustedSshHosts: [" 4090-* ", ""],
					allowCommands: [" docker ps* ", ""],
					notes: "  gpu servers  ",
				}),
			);
			const cfg = loadAutoConfig(file);
			assert.equal(cfg.error, undefined);
			assert.deepEqual(cfg.trustedPaths, [join(homedir(), ".omp", "agent", "omp-workbench")]);
			assert.deepEqual(cfg.trustedSshHosts, ["4090-*"]);
			assert.deepEqual(cfg.allowCommands, ["docker ps*"]);
			assert.equal(cfg.notes, "gpu servers");

			writeFileSync(file, JSON.stringify({ allowCommands: "x" }));
			utimesSync(file, new Date(Date.now() + 2500), new Date(Date.now() + 2500));
			const wrongType = loadAutoConfig(file);
			assert.deepEqual(wrongType.allowCommands, []);
			assert.ok(wrongType.error);

			writeFileSync(file, "{bad json");
			utimesSync(file, new Date(Date.now() + 5000), new Date(Date.now() + 5000));
			const bad = loadAutoConfig(file);
			assert.deepEqual(bad.trustedPaths, []);
			assert.ok(bad.error);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("refreshes cache when mtime changes", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-auto-cache-"));
		try {
			const file = join(dir, "auto-mode.json");
			writeFileSync(file, JSON.stringify({ trustedSshHosts: ["4090-1"] }));
			const first = loadAutoConfig(file);
			assert.deepEqual(first.trustedSshHosts, ["4090-1"]);

			writeFileSync(file, JSON.stringify({ trustedSshHosts: ["4090-2"] }));
			utimesSync(file, new Date(Date.now() + 10_000), new Date(Date.now() + 10_000));
			const second = loadAutoConfig(file);
			assert.deepEqual(second.trustedSshHosts, ["4090-2"]);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("insideTrusted", () => {
	it("allows workspace and trusted dirs only", () => {
		const cwd = "/work/proj";
		const trusted = ["/Users/test/.omp/agent/omp-workbench"];
		assert.equal(insideTrusted("/work/proj/src/a.ts", cwd, trusted), true);
		assert.equal(insideTrusted("/Users/test/.omp/agent/omp-workbench/src/a.ts", cwd, trusted), true);
		assert.equal(insideTrusted("/Users/test/.omp/agent/other/a.ts", cwd, trusted), false);
	});
});
