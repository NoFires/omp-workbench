import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildIntent } from "../src/intent.ts";

describe("buildIntent", () => {
	it("extracts skill-prompt custom_message args as instruction", () => {
		const intent = buildIntent([
			{
				type: "custom_message",
				customType: "skill-prompt",
				content: "Skill docs\nUser: fallback",
				details: { name: "server-internal-network", args: "复制训练框架到 4090-6" },
			},
		]);
		assert.match(intent.instruction, /复制训练框架到 4090-6/);
		assert.match(intent.instruction, /invoked via skill "server-internal-network"/);
	});

	it("falls back to trailing User: line when skill-prompt has no args", () => {
		const intent = buildIntent([
			{
				type: "custom_message",
				customType: "skill-prompt",
				content: "Skill body\nUser: hello",
				details: { name: "demo" },
			},
		]);
		assert.match(intent.instruction, /hello/);
		assert.match(intent.instruction, /invoked via skill "demo"/);
	});

	it("collects earlier context, post-instruction agent activity, compaction summary, and skips synthetic user", () => {
		const intent = buildIntent([
			{ type: "compaction", summary: "## Goal\nMigrate training job to 4090-6" },
			{ type: "message", message: { role: "user", content: "先看看 4090-8" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的，我先检查环境。" }] } },
			{ type: "message", message: { role: "user", content: "继续" } },
			{ type: "message", message: { role: "user", synthetic: true, content: "synthetic nudge" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "我去查看 4090-8 的目录" },
						{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ssh 4090-8 ls" } },
					],
				},
			},
		]);
		assert.equal(intent.instruction, "继续");
		assert.match(intent.context, /USER: 先看看 4090-8/);
		assert.match(intent.context, /AGENT: 好的，我先检查环境。/);
		assert.match(intent.activity, /AGENT: 我去查看 4090-8 的目录/);
		assert.match(intent.activity, /TOOL bash: ssh 4090-8 ls/);
		assert.equal(intent.summary.startsWith("## Goal\nMigrate training job"), true);
	});

	it("captures ask question and selected option label", () => {
		const intent = buildIntent([
			{ type: "message", message: { role: "user", content: "改一下配置" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "q1",
							name: "ask",
							arguments: { html: '<p>Allow?</p><input name="allow" value="yes">允许' },
						},
					],
				},
			},
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "ask",
					toolCallId: "q1",
					content: [{ type: "text", text: 'User answers: {"allow":"yes"}' }],
				},
			},
		]);
		assert.equal(intent.answerChoices, "allow = yes (允许)");
		assert.match(intent.answers, /QUESTION \(agent-written\): Allow\?/);
		assert.match(intent.answers, /USER ANSWER: allow = yes \(允许\)/);
	});
});
