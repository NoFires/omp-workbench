import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifierReport, modeReport } from "../src/doctor-report.ts";

describe("Workbench mode diagnostics", () => {
	it("ignores stale custom segments under a built-in preset and keeps Tern independent", () => {
		const report = modeReport({ bar: ["status"], preset: "minimal", left: ["status"], right: [], hooks: false }).join("\n");
		assert.match(report, /Tern composer.bar: mode: hidden; status: segment/);
		assert.match(report, /Add mode near the start of composer.bar/);
		assert.match(report, /ANSI[^\n]*\n +mode: segment; status: hidden/);
		assert.match(report, /statusLine.showHookStatus: true/);
	});

	it("recognizes status on either custom side even without footer hooks", () => {
		const report = modeReport({ bar: ["mode"], preset: "custom", left: [], right: ["status"], hooks: false }).join("\n");
		assert.match(report, /Tern composer.bar: mode: segment; status: hidden/);
		assert.match(report, /ANSI[^\n]*\n +mode: hidden; status: segment/);
		assert.match(report, /Add mode to statusLine.leftSegments/);
		assert.doesNotMatch(report, /Set statusLine.showHookStatus/);
	});

	it("distinguishes Tern's hook fallback from duplicate ANSI labels", () => {
		const report = modeReport({ bar: [], preset: "custom", left: ["status", "mode"], right: [], hooks: true }).join("\n");
		assert.match(report, /status: hook fallback/);
		assert.match(report, /status: segment \+ footer \(duplicate\)/);
	});

	it("does not guess when settings or a host preset are unknown", () => {
		const report = modeReport({ bar: undefined, preset: "other", left: ["mode", "status"], right: [], hooks: false }).join("\n");
		assert.doesNotMatch(report, /hidden|mode: segment|status: segment/);
		assert.match(report, /status: unknown/);
	});
});

describe("Workbench classifier diagnostics", () => {
	const model = { provider: "alpha", id: "fast" };

	it("checks both provider and model ID, not merely whether any model is authenticated", () => {
		const report = classifierReport("alpha/fast:low", { role: "@guard", model }, [
			{ provider: "beta", id: "fast" }, { provider: "alpha", id: "slow" },
		]).join("\n");
		assert.match(report, /Not in omp's authenticated list/);
		assert.match(report, /\/login/);
	});

	it("shows the actual fallback, without promising remote health", () => {
		const report = classifierReport("other/missing", { role: "@smol", model }, [{ ...model }]).join("\n");
		assert.match(report, /@guard unresolved; fallback @smol → alpha\/fast/);
		assert.match(report, /Listed by omp as authenticated/);
		assert.match(report, /health and quota unverified/);
	});

	it("distinguishes failure to resolve from an unavailable credential list", () => {
		const report = classifierReport(undefined, undefined, undefined).join("\n");
		assert.match(report, /No classifier resolved/);
		assert.doesNotMatch(report, /authenticated list/i);
	});

	it("does not echo credentials or terminal controls in malformed model settings", () => {
		const report = classifierReport("https://user:secret@invalid/\x1b[2J", {
			role: "session", model: { provider: "alpha", id: `sk-${"x".repeat(32)}` },
		}, undefined).join("\n");
		assert.doesNotMatch(report, /secret|\x1b|sk-x/);
		assert.match(report, /Authenticated list unavailable/);
	});
});
