import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildIntent, detectConsent } from "../src/intent.ts";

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
		assert.match(intent.earlier, /USER: 先看看 4090-8/);
		assert.match(intent.context, /AGENT: 好的，我先检查环境。/);
		assert.match(intent.activity, /AGENT: 我去查看 4090-8 的目录/);
		assert.match(intent.activity, /TOOL bash: ssh 4090-8 ls/);
		assert.equal(intent.summary.startsWith("## Goal\nMigrate training job"), true);
	});

	it("keeps the original authorization when filler replies pile up", () => {
		const entries: unknown[] = [
			{ type: "message", message: { role: "user", content: "检查unitree@192.168.123.164 密码123，看看他的wifi网卡怎么了" } },
		];
		for (let i = 0; i < 30; i++) {
			entries.push({
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: " ." },
						{ type: "toolCall", id: `t${i}`, name: "bash", arguments: { command: "ip -br link" } },
					],
				},
			});
		}
		entries.push({
			type: "message",
			message: { role: "assistant", content: [{ type: "text", text: "诊断结论".repeat(475) }] },
		});
		entries.push({ type: "message", message: { role: "user", content: "重启了" } });
		entries.push({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: " ." },
					{
						type: "toolCall",
						id: "x",
						name: "bash",
						arguments: { command: "expect -c 'spawn ssh unitree@192.168.123.164'" },
					},
				],
			},
		});

		const intent = buildIntent(entries);
		assert.equal(intent.instruction, "重启了");
		assert.match(intent.earlier, /密码123/);
		assert.doesNotMatch(intent.context, /AGENT: \.$/m);
		assert.match(intent.context, /诊断结论/);
		assert.match(intent.activity, /TOOL bash: expect/);
		assert.doesNotMatch(intent.activity, /AGENT: \./);
	});

	it("always keeps the first user message alongside the most recent earlier user messages", () => {
		const entries = Array.from({ length: 9 }, (_, i) => ({
			type: "message",
			message: { role: "user", content: `msg${i + 1}` },
		}));
		const intent = buildIntent(entries);
		assert.equal(intent.instruction, "msg9");
		assert.match(intent.earlier, /USER: msg1/);
		assert.match(intent.earlier, /USER: msg8/);
		assert.doesNotMatch(intent.earlier, /USER: msg2/);
	});

	it("keeps an ask consent given before a later follow-up", () => {
		const intent = buildIntent([
			{ type: "message", message: { role: "user", content: "检查unitree@192.168.123.164 密码123，看看他的wifi网卡怎么了" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: " ." }] } },
			{ type: "message", message: { role: "user", content: "重启了" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "q1",
							name: "ask",
							arguments: { html: '<p>是否允许继续远程只读检查</p><input type="radio" name="allow" value="yes"> 允许，继续查' },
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
					content: [{ type: "text", text: 'User answers:\n{\n  "allow": "yes"\n}' }],
				},
			},
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: " ." }] } },
			{ type: "message", message: { role: "user", content: "继续" } },
		]);
		assert.equal(intent.instruction, "继续");
		assert.match(intent.earlier, /密码123/);
		assert.match(intent.earlier, /USER: 重启了/);
		assert.match(intent.earlier, /USER ANSWER \(to agent question: 是否允许继续远程只读检查/);
		assert.match(intent.earlier, /allow = yes \(允许，继续查\)/);
		assert.equal(intent.answers, "");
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

	it("collects userHosts from user messages and approved ask forms only", () => {
		const intent = buildIntent([
			{ type: "message", message: { role: "user", content: "检查unitree@192.168.123.164 密码123" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "顺便提一下 10.9.9.9 不在范围内" }] } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "q1",
							name: "ask",
							arguments: { html: '<p>检查 10.0.0.5?</p><input name="allow" value="yes">允许' },
						},
						{
							type: "toolCall",
							id: "q2",
							name: "ask",
							arguments: { html: '<p>检查 10.0.0.6?</p><input name="allow" value="no">不允许' },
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
			{
				type: "message",
				message: {
					role: "toolResult",
					toolName: "ask",
					toolCallId: "q2",
					content: [{ type: "text", text: 'User answers: {"allow":"no"}' }],
				},
			},
		]);
		assert.equal(intent.userHosts.includes("192.168.123.164"), true);
		assert.equal(intent.userHosts.includes("10.0.0.5"), true);
		assert.equal(intent.userHosts.includes("10.9.9.9"), false);
		assert.equal(intent.userHosts.includes("10.0.0.6"), false);
	});
});

describe("detectConsent", () => {
	it("detects user consent from instructions, prohibitions, and ask answers", () => {
		assert.equal(detectConsent(buildIntent([{ type: "message", message: { role: "user", content: "改吧" } }])), true);
		assert.equal(
			detectConsent(buildIntent([{ type: "message", message: { role: "user", content: "只看不改，分析一下" } }])),
			false,
		);
		assert.equal(
			detectConsent(buildIntent([{ type: "message", message: { role: "user", content: "为什么报错" } }])),
			false,
		);
		assert.equal(detectConsent(buildIntent([{ type: "message", message: { role: "user", content: "继续" } }])), true);

		const askEntries = (val: "yes" | "no", label: string) => [
			{ type: "message", message: { role: "user", content: "看下状态" } },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{
							type: "toolCall",
							id: "q1",
							name: "ask",
							arguments: { html: `<p>Allow?</p><input name="allow" value="${val}">${label}` },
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
					content: [{ type: "text", text: `User answers: {"allow":"${val}"}` }],
				},
			},
		];
		assert.equal(detectConsent(buildIntent(askEntries("yes", "允许，继续查"))), true);
		assert.equal(detectConsent(buildIntent(askEntries("no", "不允许"))), false);
	});
});
