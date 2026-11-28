import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { hostMatches, isTrivialCommand } from "../src/shell.ts";

describe("hostMatches", () => {
	it("matches host glob patterns after stripping user@", () => {
		assert.equal(hostMatches("hqg@4090-3", ["4090-*"]), true);
		assert.equal(hostMatches("4090-30x", ["4090-?"]), false);
	});
});

describe("isTrivialCommand", () => {
	it("allows read-only inspection and filter pipelines", () => {
		assert.equal(isTrivialCommand("find . | sort | head"), true);
		assert.equal(isTrivialCommand("nvidia-smi --query-gpu=memory.used --format=csv,noheader"), true);
	});

	it("blocks mutating variants of read-only tools", () => {
		assert.equal(isTrivialCommand("sort -o out in"), false);
		assert.equal(isTrivialCommand("hostname foo"), false);
		assert.equal(isTrivialCommand("tree -o out"), false);
		assert.equal(isTrivialCommand("nvidia-smi -pm 1"), false);
	});

	it("allows read-only ssh commands on trusted hosts only", () => {
		const hosts = ["4090-*"];
		assert.equal(isTrivialCommand("ssh 4090-8 'ls -la /home/hqg; nvidia-smi'", hosts), true);
		assert.equal(
			isTrivialCommand("ssh -o BatchMode=yes -o ConnectTimeout=8 hqg@4090-3 'ps aux | grep train'", hosts),
			true,
		);
		assert.equal(isTrivialCommand("ssh 4090-8 'ls -la /home/hqg; nvidia-smi'", []), false);
		assert.equal(isTrivialCommand("ssh 4090-8 'rm -rf /data/x'", hosts), false);
		assert.equal(isTrivialCommand("ssh -o RemoteCommand=ls 4090-8 ls", hosts), false);
		assert.equal(isTrivialCommand("ssh -L 80:x:80 4090-8 ls", hosts), false);
		assert.equal(isTrivialCommand("ssh 4090-8", hosts), false);
		assert.equal(isTrivialCommand("ssh other 'ls'", hosts), false);
		assert.equal(isTrivialCommand("ssh 4090-8 'ls > /tmp/x'", hosts), false);
	});
});
