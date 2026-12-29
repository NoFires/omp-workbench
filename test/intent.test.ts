import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildIntent, canAllowTrustedChange, clipForVeto, detectConsent, extendsBranch, type IntentCache, updateIntentCache } from "../src/intent.ts";

const user = (content: string) => ({ type: "message", message: { role: "user", content } });

function answer(id: string, question: string, value: string, label: string, name = "allow") {
	const html = `<p>${question}</p><input name="${name}" value="${value}">${label}`;
	return [
		{ type: "message", message: { role: "assistant", content: [{ type: "toolCall", id, name: "ask", arguments: { html } }] } },
		{ type: "message", message: {
			role: "toolResult", toolName: "ask", toolCallId: id, content: `User answers: ${JSON.stringify({ [name]: value })}`,
		} },
	];
}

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
	it("keeps review and inquiry separate from requests to carry out the change", () => {
		for (const text of [
			"还有什么东西，你看看有什么可以优化", "为什么修改失败了？", "你先看看", "分析一下上次更新失败的原因",
			"Review the proposed fix", "Please check whether we should update this", "What else can we optimize?",
		]) {
			const intent = buildIntent([user("修复旧问题"), user(text)]);
			assert.equal(intent.scope.permission, "review", text);
			assert.equal(canAllowTrustedChange(intent), false, text);
		}
		for (const text of ["帮我优化一下", "按你说的改吧", "Please fix the bug", "Optimize the cache"]) {
			assert.equal(canAllowTrustedChange(buildIntent([user(text)])), true, text);
		}
	});

	it("inherits only the active task, never a blanket pass or a stale grant", () => {
		const ongoing = buildIntent([user("修改配置文件"), user("继续"), user("continue")]);
		assert.equal(detectConsent(ongoing), true);
		assert.equal(ongoing.scope.instruction, "修改配置文件");
		assert.equal(canAllowTrustedChange(ongoing), false);
		for (const text of ["你先看看", "只读，别改代码", "Just review the fix", "Why did the update fail?"]) {
			const intent = buildIntent([user("帮我改一下"), user(text), user("继续"), user("继续")]);
			assert.equal(detectConsent(intent), false, text);
			assert.equal(intent.scope.instruction, text);
		}
	});

	it("preserves the last instruction and detects prohibitions before clipping", () => {
		const pasted = `日志：\n${"x".repeat(5000)}\n`;
		const direct = buildIntent([user(`${pasted}帮我优化一下`)]);
		assert.match(direct.instruction, /帮我优化一下$/);
		assert.equal(canAllowTrustedChange(direct), true);
		const end = buildIntent([user(`修改配置\n${pasted}不要修改任何文件`)]);
		assert.match(end.instruction, /不要修改任何文件$/);
		assert.equal(end.scope.permission, "readonly");
		const middle = buildIntent([user(`${pasted}只读\n${pasted}帮我优化一下`)]);
		assert.equal(middle.scope.permission, "readonly");
	});

	it("keeps meaningful form consent and refusals across unrelated answers and follow-ups", () => {
		const accept = answer("a", "允许修改文件吗？", "yes", "允许");
		const deny = answer("b", "Apply the edit?", "no", "No");
		const color = answer("c", "Dark theme?", "yes", "Yes", "theme");
		const inspect = answer("d", "继续检查是否需要修改？", "yes", "继续查");
		assert.equal(canAllowTrustedChange(buildIntent([user("你先看看"), ...accept, ...color])), true);
		assert.equal(detectConsent(buildIntent([user("你先看看"), ...accept, user("继续")])), true);
		assert.equal(detectConsent(buildIntent([user("你先看看"), ...inspect, ...color])), false);
		assert.equal(buildIntent([user("改一下"), ...deny, ...color, user("继续")]).scope.permission, "readonly");
		assert.equal(buildIntent([user("只看不改"), ...accept, ...color]).scope.permission, "readonly");
		assert.equal(buildIntent([user("改一下"), ...deny, ...accept]).scope.permission, "readonly");
	});

	it("uses visible form labels, never timed-out defaults, hidden values, or unchosen notes", () => {
		const [ask, result] = answer("a", "修改？", "yes", "允许修改");
		const form = (details: unknown) => buildIntent([user("你先看看"), ask, {
			...result, message: { ...result.message, details },
		}]);
		assert.equal(detectConsent(form({ timedOut: true })), false);
		assert.equal(detectConsent(form({ answers: [] })), false);
		const chosen = buildIntent([user("看下状态"), {
			type: "message", message: {
				role: "toolResult", toolName: "ask", toolCallId: "q",
				content: 'User answers: {"action":"second"}\nOption notes:\n(not chosen) 只读',
				details: { answers: [{ name: "action", question: "下一步", answer: "立即修改" }] },
			},
		}]);
		assert.equal(detectConsent(chosen), true);
	});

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
		assert.equal(detectConsent(buildIntent([user("继续")])), false);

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
		assert.equal(detectConsent(buildIntent(askEntries("yes", "允许，继续查"))), false);
		assert.equal(detectConsent(buildIntent(askEntries("no", "不允许"))), false);
	});

	it("does not fabricate consent from pasted code blocks, stack traces, or pure questions", () => {
		const pastedLog = [
			"这是什么情况",
			"```",
			"Error: failed to install / run update; fix required",
			"```",
		].join("\n");
		assert.equal(detectConsent(buildIntent([{ type: "message", message: { role: "user", content: pastedLog } }])), false);

		const stackTrace = [
			"为什么报错？",
			"  at run (/app/index.js:12:3)",
			"Error: cannot update file, status ok",
		].join("\n");
		assert.equal(detectConsent(buildIntent([{ type: "message", message: { role: "user", content: stackTrace } }])), false);

		assert.equal(
			detectConsent(buildIntent([{ type: "message", message: { role: "user", content: "Why did npm install fail?" } }])),
			false,
		);
		assert.equal(
			detectConsent(
				buildIntent([
					{
						type: "message",
						message: { role: "user", content: "帮我修一下这个报错\n```\nError: failed to install\n```" },
					},
				]),
			),
			true,
		);
	});
});

describe("clipForVeto", () => {
	it("preserves both opening prohibition and trailing ask answers on long instructions", () => {
		const head = "只看不改，先帮我分析下面这段很长的报错日志：";
		const middle = "x".repeat(2500);
		const tail = "\n\nLater answers from the user, newest last:\nallow = no (不允许)";
		const clipped = clipForVeto(`${head}${middle}${tail}`, 1200);
		assert.ok(clipped.length <= 1200);
		assert.match(clipped, /只看不改/);
		assert.match(clipped, /allow = no/);
	});
});

describe("updateIntentCache", () => {
	it("drops sibling consent, old hosts, and pre-clear context even on resume", () => {
		const first = { ...user("修复 ssh example.test"), id: "first" };
		const grant = { ...user("改一下"), id: "grant" };
		const cache = updateIntentCache(undefined, [first, grant]);
		const sibling = [first, { ...user("只读"), id: "deny" }];
		assert.equal(extendsBranch(cache, sibling), false);
		assert.equal(updateIntentCache(cache, sibling).intent.scope.permission, "readonly");
		const reset = [first, grant, { type: "reset_boundary" }, user("继续")];
		const after = updateIntentCache(cache, reset).intent;
		assert.deepEqual(after, buildIntent(reset));
		assert.equal(detectConsent(after), false);
		assert.equal(after.earlier, "");
		assert.deepEqual(after.userHosts, []);
	});

	it("matches full buildIntent across incremental appends, new instructions, compaction, and branch truncation", () => {
		const entries: unknown[] = [
			{ type: "message", message: { role: "user", content: "先检查 4090-8" } },
			{ type: "message", message: { role: "assistant", content: [{ type: "text", text: "好的，我来检查 4090-8 的状态。" }] } },
		];
		let cache: IntentCache | undefined;
		const check = () => {
			cache = updateIntentCache(cache, entries);
			assert.deepEqual(cache.intent, buildIntent(entries));
		};
		check();
		// No-op call with identical entries returns cached object directly.
		assert.equal(updateIntentCache(cache, entries), cache);

		entries.push({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "正在查看 GPU 使用率和进程情况" },
					{ type: "toolCall", id: "t1", name: "bash", arguments: { command: "ssh 4090-8 nvidia-smi" } },
				],
			},
		});
		check();

		entries.push({
			type: "message",
			message: {
				role: "assistant",
				content: [
					{
						type: "toolCall",
						id: "q1",
						name: "ask",
						arguments: { html: '<p>检查 10.0.0.9?</p><input name="ok" value="yes">允许' },
					},
				],
			},
		});
		check();

		entries.push({
			type: "message",
			message: {
				role: "toolResult",
				toolName: "ask",
				toolCallId: "q1",
				content: [{ type: "text", text: 'User answers: {"ok":"yes"}' }],
			},
		});
		check();

		// New user instruction triggers full rebuild.
		entries.push({ type: "message", message: { role: "user", content: "继续修一下" } });
		check();

		// Compaction entry triggers full rebuild.
		entries.push({ type: "compaction", summary: "Checked 4090-8 and 10.0.0.9" });
		check();

		// Branch rewind (shorter array) invalidates cache cleanly.
		entries.length = 2;
		check();
	});
});
