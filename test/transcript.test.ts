import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, type TestContext } from "node:test";
import { findTranscript, readTranscript } from "../src/transcript.ts";

async function journal(t: TestContext, body: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "omp-wb-transcript-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const path = join(dir, "session.jsonl");
	await writeFile(path, body);
	return path;
}

function message(role: string, content: unknown): string {
	return JSON.stringify({ type: "message", message: { role, content } });
}

it("reads text on both sides of compaction, ignoring malformed, private and non-conversation records", async t => {
	const path = await journal(t, [
		'{"type":"title","title":"internal"}',
		'{"type":"session","id":"test"}',
		message("user", "first\r\n\tcode\n\nlast").replace('"role":', '"role" : '),
		'{"type":"message","message":{"role":"user",',
		message("toolResult", "internal"),
		message("developer", "internal"),
		'{"type":"compaction","summary":"internal"}',
		'{"type":"custom","message":{"role":"user","content":"internal"}}',
		message("assistant", [
			null, { type: "thinking", text: "internal" }, { type: "text", hidden: true, text: "internal" },
			{ type: "toolCall", arguments: { text: "internal" } }, { type: "secret", text: "internal" },
			{ type: "text", text: "↳ internal\n\x1b[32mreply\x1b[0m\n" },
			{ type: "text", text: "\x1b]52;c;YWJj\x07\u202eok\u009b" },
		]),
		message("assistant", [{ type: "thinking", thinking: "internal" }]),
		"",
	].join("\r\n"));
	const { signal } = new AbortController();
	const messages = await Array.fromAsync(readTranscript(path, "newer", signal));
	assert.deepEqual(messages.map(m => [m.role, m.text]), [
		["user", "first\n    code\n\nlast"], ["assistant", "reply\nok"],
	]);
	assert.deepEqual(await Array.fromAsync(readTranscript(path, "older", signal)), messages.reverse());
	assert.equal(await findTranscript(path, "internal", signal), undefined);
});

it("finds a literal match well outside a 1 MiB tail and seeks to its byte position across split UTF-8", async t => {
	const long = "界".repeat(120_000) + "\n[Needle.*]";
	const body = [
		message("user", "开头"), message("assistant", long), '{"type":"compaction"}',
		message("toolResult", "x".repeat(1_200_000)), message("user", "末尾"),
	].join("\n"); // No final newline.
	const path = await journal(t, body);
	const { signal } = new AbortController();
	const hit = await findTranscript(path, "[needle.*]", signal);
	assert.ok(hit);
	assert.equal(hit.index, long.indexOf("["));
	assert.match(hit.excerpt, /\[Needle\.\*\]/);
	const rows = await Array.fromAsync(readTranscript(path, "newer", signal, hit.start));
	assert.deepEqual(rows.map(m => m.text), [long, "末尾"]);
	assert.equal(rows[0].end, hit.end);
	assert.equal(rows[1].end, Buffer.byteLength(body));
	const previous = await Array.fromAsync(readTranscript(path, "older", signal, hit.start));
	assert.deepEqual(previous.map(m => m.text), ["开头"]);
	assert.equal(previous[0].start, 0);
});

it("resumes between matching messages without repeating a hit or searching credentials", async t => {
	const credential = "sk-" + "a".repeat(32);
	const path = await journal(t, [message("user", "old\nphrase"), message("assistant", `phrase ${credential}`)].join("\n"));
	const { signal } = new AbortController();
	const latest = await findTranscript(path, "phrase", signal);
	assert.ok(latest);
	assert.equal(latest.role, "assistant");
	assert.ok(!latest.excerpt.includes(credential));
	assert.equal(await findTranscript(path, credential, signal), undefined);
	const older = await findTranscript(path, "old phrase", signal, "older", latest.start);
	assert.ok(older);
	assert.equal(older.role, "user");
	assert.deepEqual(await findTranscript(path, "phrase", signal, "newer", older.end), latest);
});

it("stops an in-flight scan even with messages still buffered and reports missing files", async t => {
	const path = await journal(t, message("user", "one") + "\n" + message("assistant", "two"));
	const controller = new AbortController();
	const stream = readTranscript(path, "newer", controller.signal);
	assert.equal((await stream.next()).value.text, "one");
	controller.abort();
	await assert.rejects(stream.next(), { name: "AbortError" });
	await assert.rejects(findTranscript(`${path}.missing`, "one", new AbortController().signal), { code: "ENOENT" });
});
