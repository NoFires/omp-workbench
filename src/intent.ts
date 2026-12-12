/**
 * Pure intent and context extraction from session entries for the auto-mode
 * classifier. Kept free of host imports so unit tests can run it directly.
 */

export interface Intent {
	/** Earlier user messages and ask-form answers before the instruction, oldest first; the first user message is always kept. */
	earlier: string;
	/** Latest non-synthetic user message or skill prompt, clipped to INSTRUCTION_CHARS. */
	instruction: string;
	/**
	 * The user's answers to `ask` forms after that message, each with the
	 * question summarized ("allow = yes (允许，改…)"). Form answers are not user
	 * messages, so without this "yes" in a form never counted as consent.
	 */
	answers: string;
	/** The user-authored part of `answers`: chosen values and their option labels only. */
	answerChoices: string;
	/** Most recent substantive agent prose before the instruction, oldest first. */
	context: string;
	/** Agent replies and tool calls after the instruction, oldest first. */
	activity: string;
	/** Latest compaction summary, if any. */
	summary: string;
	/** Lowercase hostnames/IPs named in user messages or positively answered ask forms. */
	userHosts: string[];
}

const INSTRUCTION_CHARS = 3000;
const EARLIER_MESSAGES = 6;
const EARLIER_MESSAGE_CHARS = 600;
const EARLIER_CHARS = 2400;
const CONTEXT_MESSAGES = 4;
const CONTEXT_CHARS = 2400;
const MESSAGE_CHARS = 800;
const QUESTION_CHARS = 600;
const ANSWERS_CHARS = 1500;
const ACTIVITY_ITEMS = 8;
const ACTIVITY_CHARS = 2000;
const ACTIVITY_ITEM_CHARS = 300;
const SUMMARY_CHARS = 1500;

function isSubstantive(text: string): boolean {
	return text.replace(/[\s\p{P}\p{S}]/gu, "").length >= 8;
}

const PROHIBITION_CUE =
	/不要|不用|不必|别|勿|禁止|不准|不许|不能|不可|只看|只读|只查|只分析|只解释|只回答|只说|仅[看读查分析解释]|不改|不动|无需修改|不需要修改|先不|暂时不|保持原样|\b(?:don'?t|do not|never|no (?:edits?|changes?|modifications?|writes?)|read[- ]?only|dry[- ]?run|without (?:chang|modif|edit|touch|writ)\w*|(?:just|only) (?:look|read|explain|review|check|analy[sz]e|describe|tell)|leave (?:\w+ ){0,3}alone|hands off)\b/i;

export function mayForbidWrites(instruction: string): boolean {
	return PROHIBITION_CUE.test(instruction);
}

/** Keep both the head (opening prohibition) and the tail (latest ask answers) when clipping for veto. */
export function clipForVeto(text: string, max = 1200): string {
	if (text.length <= max) return text;
	const head = Math.floor(max * 0.42);
	const tail = max - head - 3;
	return `${text.slice(0, head)}\n…\n${text.slice(-tail)}`;
}

export function isNegativeChoice(text: string): boolean {
	return /(?:^|[=\s(,;])(?:no|n|deny|denied|reject|cancel|false|skip)\b|不允许|不同意|拒绝|不要|取消|不行|别/i.test(text);
}

export function isPositiveChoice(text: string): boolean {
	return (
		!isNegativeChoice(text) &&
		/(?:^|[=\s(,;])(?:yes|y|ok|okay|allow|allowed|approve|approved|true|confirm|continue|proceed|go)\b|允许|同意|可以|确认|继续|好的|是的|执行|开始/i.test(
			text,
		)
	);
}

export function extractHosts(text: string): string[] {
	const hosts = new Set<string>();
	const add = (raw: string): void => {
		const cleaned = raw.trim().replace(/\.$/, "").toLowerCase();
		if (cleaned) hosts.add(cleaned);
	};
	for (const match of text.matchAll(/(?:^|[\s'"=])[\w.-]+@([A-Za-z0-9][\w.-]*)/g)) {
		if (match[1]) add(match[1]);
	}
	for (const match of text.matchAll(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g)) {
		add(match[0]);
	}
	for (const match of text.matchAll(/\bssh\s+(?:-\S+\s+)*(?:[\w.-]+@)?([A-Za-z0-9][\w.-]*)/g)) {
		if (match[1]) add(match[1]);
	}
	return [...hosts];
}

const EXPLICIT_ACTION_REQUEST =
	/改吧|改一下|改掉|修改|修复|修一下|修好|帮我改|帮我修|帮我优化|帮我更新|帮我装|直接改|动手|开始|执行|删掉|删除|清理|提交|安装|装一下|升级|更新|重命名|迁移|部署|运行|跑一下|跑起来|重启|继续|搞定|弄好|同意|允许|优化|按.{0,6}(?:做|改|来)|^(?:好|好的|行|可以|嗯|对|ok|okay|yes|yep|sure)[!！。.]*$|\b(?:go ahead|do it|proceed|please\s+(?:fix|apply|implement|change|update|install|commit|delete|remove|rename|run|optimize))\b/i;

const ENGLISH_IMPERATIVE_ACTION =
	/\b(?:fix|apply|implement|change|update|install|commit|delete|remove|rename|run|continue|optimize)\b/i;

const STACK_OR_ERROR_LINE =
	/^\s*(?:at\s+\S+\s*\(|Traceback\s*\(|File\s+"[^"]+",\s*line\s+\d+|(?:Error|TypeError|SyntaxError|ReferenceError|RangeError|PermissionError|OSError|fatal|error):|\d+\s*\|\s|\^\s*$)/i;

/** Strip pasted code fences, inline code, and stack/error lines so log text cannot fabricate consent. */
function stripPastedNoise(text: string): string {
	const withoutFences = text.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
	return withoutFences
		.split(/\r?\n/)
		.filter(line => !STACK_OR_ERROR_LINE.test(line))
		.join("\n")
		.trim();
}

export function detectConsent(intent: Intent): boolean {
	if (mayForbidWrites(intent.instruction)) return false;
	const choiceLines = intent.answerChoices
		.split("\n")
		.map(line => line.trim())
		.filter(Boolean);
	const last = choiceLines[choiceLines.length - 1];
	if (last) {
		if (isNegativeChoice(last)) return false;
		if (isPositiveChoice(last)) return true;
	}
	const prose = stripPastedNoise(intent.instruction);
	if (!prose) return false;
	if (EXPLICIT_ACTION_REQUEST.test(prose)) return true;
	// Pure questions (e.g. "Why did update fail?") should not trigger consent from an English verb alone.
	if (/[?？]\s*$/.test(prose) || /为什么|怎么回事|什么情况|啥情况|是什么/.test(prose)) return false;
	return ENGLISH_IMPERATIVE_ACTION.test(prose);
}

function textOf(message: unknown): string {
	if (typeof message !== "object" || message === null || !("content" in message)) return "";
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (typeof block !== "object" || block === null) continue;
		if (!("type" in block) || block.type !== "text") continue;
		if (!("text" in block) || typeof block.text !== "string") continue;
		parts.push(block.text);
	}
	// Replies written before the ↳ preview became display-only still carry it.
	return parts.join("\n").replace(/^↳ [^\n]*(?:\n+|$)/, "");
}

function stripHtml(html: string): string {
	return html
		.replace(/<[^>]*>/g, " ")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/&amp;/g, "&")
		.replace(/\s+/g, " ")
		.trim();
}

/** Label text right after `<input name=… value=…>`, the option the user picked. */
function optionLabel(html: string, name: string, value: string): string | undefined {
	const name_ = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const value_ = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const input = new RegExp(`<input\\b(?=[^>]*\\bname="${name_}")(?=[^>]*\\bvalue="${value_}")[^>]*>([^<]*)`, "i");
	const label = stripHtml(html.match(input)?.[1] ?? "");
	return label || undefined;
}

/** `name = value (label)` lines for one ask result; free text when it is not JSON. */
function describeAnswers(resultText: string, html: string): string[] {
	const body = resultText.replace(/^\s*User answers:\s*/i, "");
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return body.trim() ? [body.trim()] : [];
	}
	if (typeof parsed !== "object" || parsed === null) return [String(parsed)];
	return Object.entries(parsed).map(([name, raw]) => {
		const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
		const shown = values.map(value => {
			const label = optionLabel(html, name, value);
			return label ? `${value} (${label})` : value;
		});
		return `${name} = ${shown.join(", ")}`;
	});
}

function userTextOf(entry: unknown): string | undefined {
	if (typeof entry !== "object" || entry === null || !("type" in entry)) return undefined;
	if (entry.type === "message" && "message" in entry) {
		const message = entry.message;
		if (typeof message !== "object" || message === null || !("role" in message)) return undefined;
		if (message.role !== "user") return undefined;
		if ("synthetic" in message && message.synthetic === true) return undefined;
		const text = textOf(message).trim();
		return text || undefined;
	}
	if (entry.type === "custom_message" && "customType" in entry && entry.customType === "skill-prompt") {
		const details =
			"details" in entry && typeof entry.details === "object" && entry.details !== null
				? (entry.details as Record<string, unknown>)
				: undefined;
		const argsText = details && typeof details.args === "string" ? details.args.trim() : "";
		let fromContent = "";
		if (!argsText) {
			const rawContent = "content" in entry && typeof entry.content === "string" ? entry.content : textOf(entry);
			const marker = "\nUser: ";
			const idx = rawContent.lastIndexOf(marker);
			if (idx >= 0) fromContent = rawContent.slice(idx + marker.length).trim();
		}
		const text = argsText || fromContent;
		const name = details && typeof details.name === "string" && details.name.trim() ? details.name.trim() : "?";
		return text ? `${text}\n(invoked via skill "${name}")` : `(user invoked skill "${name}" with no further text)`;
	}
	return undefined;
}

function collapseSpace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function formatToolCall(name: string, args: unknown): string {
	let arg = "";
	if (typeof args === "object" && args !== null) {
		const rec = args as Record<string, unknown>;
		if (typeof rec.command === "string") arg = rec.command;
		else if (typeof rec.path === "string") arg = rec.path;
		else arg = JSON.stringify(args);
	} else if (args !== undefined) {
		arg = String(args);
	}
	const clean = collapseSpace(arg);
	const line = clean ? `TOOL ${name}: ${clean}` : `TOOL ${name}`;
	return line.slice(0, ACTIVITY_ITEM_CHARS);
}

function messageRecordOf(entry: unknown): Record<string, unknown> | undefined {
	if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message") return undefined;
	if (!("message" in entry) || typeof entry.message !== "object" || entry.message === null) return undefined;
	return entry.message as Record<string, unknown>;
}

function collectAskQuestions(entry: unknown, questions: Map<string, string>): void {
	const message = messageRecordOf(entry);
	if (!message || message.role !== "assistant" || !Array.isArray(message.content)) return;
	for (const block of message.content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b.type !== "toolCall" || b.name !== "ask" || typeof b.id !== "string") continue;
		const args = (typeof b.arguments === "object" && b.arguments !== null ? b.arguments : {}) as Record<string, unknown>;
		questions.set(b.id, typeof args.html === "string" ? args.html : JSON.stringify(args));
	}
}

function collectPostInstructionEntry(
	entry: unknown,
	questions: Map<string, string>,
	userHosts: Set<string>,
	answers: string[],
	choices: string[],
	activityItems: string[],
): void {
	const message = messageRecordOf(entry);
	if (!message) return;
	if (message.role === "assistant") {
		const prose = collapseSpace(textOf(message));
		if (prose && isSubstantive(prose)) activityItems.push(`AGENT: ${prose}`.slice(0, ACTIVITY_ITEM_CHARS));
		if (Array.isArray(message.content)) {
			for (const block of message.content) {
				if (typeof block !== "object" || block === null) continue;
				const b = block as Record<string, unknown>;
				if (b.type !== "toolCall" || typeof b.name !== "string") continue;
				if (b.name === "ask") continue;
				activityItems.push(formatToolCall(b.name, b.arguments));
			}
		}
	} else if (message.role === "toolResult" && message.toolName === "ask" && !message.isError) {
		const html = typeof message.toolCallId === "string" ? (questions.get(message.toolCallId) ?? "") : "";
		const lines = describeAnswers(textOf(message), html);
		if (lines.length === 0) return;
		const joined = lines.join("; ");
		if (isPositiveChoice(joined)) {
			for (const h of extractHosts(stripHtml(html))) userHosts.add(h);
		}
		answers.push(`QUESTION (agent-written): ${stripHtml(html).slice(0, QUESTION_CHARS)}\nUSER ANSWER: ${joined}`);
		choices.push(joined);
	}
}

function formatRecentActivity(activityItems: readonly string[]): string {
	const recent = activityItems.slice(-ACTIVITY_ITEMS);
	while (recent.length > 0 && recent.join("\n").length > ACTIVITY_CHARS) {
		recent.shift();
	}
	return recent.join("\n");
}

function isCompactionEntry(entry: unknown): boolean {
	return typeof entry === "object" && entry !== null && "type" in entry && entry.type === "compaction";
}

export interface IntentCache {
	count: number;
	lastEntry: unknown;
	instructionAt: number;
	earlier: string;
	instruction: string;
	context: string;
	summary: string;
	questions: Map<string, string>;
	userHosts: Set<string>;
	answers: string[];
	choices: string[];
	activityItems: string[];
	intent: Intent;
}

function buildIntentState(entries: readonly unknown[]): IntentCache {
	const questions = new Map<string, string>();
	for (const entry of entries) collectAskQuestions(entry, questions);

	const userHosts = new Set<string>();
	for (const entry of entries) {
		const userText = userTextOf(entry);
		if (userText !== undefined) {
			for (const h of extractHosts(userText)) userHosts.add(h);
			continue;
		}
		const message = messageRecordOf(entry);
		if (message && message.role === "toolResult" && message.toolName === "ask" && !message.isError) {
			const html = typeof message.toolCallId === "string" ? (questions.get(message.toolCallId) ?? "") : "";
			const lines = describeAnswers(textOf(message), html);
			if (lines.length > 0 && isPositiveChoice(lines.join("; "))) {
				for (const h of extractHosts(stripHtml(html))) userHosts.add(h);
			}
		}
	}

	let instructionAt = -1;
	let instruction = "";
	for (let i = entries.length - 1; i >= 0; i--) {
		const text = userTextOf(entries[i]);
		if (text === undefined) continue;
		instruction = text.slice(0, INSTRUCTION_CHARS);
		instructionAt = i;
		break;
	}

	const answers: string[] = [];
	const choices: string[] = [];
	const activityItems: string[] = [];
	for (let i = instructionAt + 1; i < entries.length; i++) {
		collectPostInstructionEntry(entries[i], questions, userHosts, answers, choices, activityItems);
	}

	const earlierItems: string[] = [];
	const collectedEarlierIndices = new Set<number>();
	let earlierUsed = 0;
	for (let i = instructionAt - 1; i >= 0; i--) {
		if (earlierItems.length >= EARLIER_MESSAGES - 1 || earlierUsed >= EARLIER_CHARS) break;
		const entry = entries[i];
		const userText = userTextOf(entry);
		if (userText !== undefined) {
			const clipped = userText.slice(0, Math.min(EARLIER_MESSAGE_CHARS, EARLIER_CHARS - earlierUsed));
			if (!clipped) continue;
			earlierUsed += clipped.length;
			collectedEarlierIndices.add(i);
			earlierItems.unshift(`USER: ${clipped}`);
			continue;
		}
		const message = messageRecordOf(entry);
		if (message && message.role === "toolResult" && message.toolName === "ask" && !message.isError) {
			const html = typeof message.toolCallId === "string" ? (questions.get(message.toolCallId) ?? "") : "";
			const lines = describeAnswers(textOf(message), html);
			if (lines.length === 0) continue;
			const item = `USER ANSWER (to agent question: ${stripHtml(html).slice(0, 200)}): ${lines.join("; ")}`;
			const clipped = item.slice(0, Math.min(EARLIER_MESSAGE_CHARS, EARLIER_CHARS - earlierUsed));
			if (!clipped) continue;
			earlierUsed += clipped.length;
			collectedEarlierIndices.add(i);
			earlierItems.unshift(clipped);
		}
	}
	for (let i = 0; i < instructionAt; i++) {
		const firstText = userTextOf(entries[i]);
		if (firstText === undefined) continue;
		if (!collectedEarlierIndices.has(i)) {
			const clipped = firstText.slice(0, EARLIER_MESSAGE_CHARS);
			if (clipped) earlierItems.unshift(`USER: ${clipped}`);
		}
		break;
	}

	const context: string[] = [];
	let used = 0;
	for (let i = instructionAt - 1; i >= 0; i--) {
		if (context.length >= CONTEXT_MESSAGES || used >= CONTEXT_CHARS) break;
		const message = messageRecordOf(entries[i]);
		if (!message || message.role !== "assistant") continue;
		const text = textOf(message).trim();
		if (!text || !isSubstantive(text)) continue;
		const clipped = text.slice(0, Math.min(MESSAGE_CHARS, CONTEXT_CHARS - used));
		used += clipped.length;
		context.unshift(`AGENT: ${clipped}`);
	}

	let summary = "";
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (!isCompactionEntry(entry)) continue;
		if (typeof entry === "object" && entry !== null && "summary" in entry && typeof entry.summary === "string") {
			summary = entry.summary.trim().slice(0, SUMMARY_CHARS);
			break;
		}
	}

	const earlier = earlierItems.join("\n\n");
	const contextStr = context.join("\n\n");
	const intent: Intent = {
		earlier,
		instruction,
		answers: answers.join("\n\n").slice(-ANSWERS_CHARS),
		answerChoices: choices.join("\n").slice(-ANSWERS_CHARS),
		context: contextStr,
		activity: formatRecentActivity(activityItems),
		summary,
		userHosts: [...userHosts],
	};

	return {
		count: entries.length,
		lastEntry: entries.length > 0 ? entries[entries.length - 1] : undefined,
		instructionAt,
		earlier,
		instruction,
		context: contextStr,
		summary,
		questions,
		userHosts,
		answers,
		choices,
		activityItems,
		intent,
	};
}

/**
 * Extract the latest user instruction (including skill invocations), any `ask`
 * answers and agent activity after it, earlier conversation context, and the
 * latest compaction summary.
 */
export function buildIntent(entries: readonly unknown[]): Intent {
	return buildIntentState(entries).intent;
}

/**
 * Incrementally update a cached `Intent` when entries are only appended since
 * the previous tool call, avoiding O(N) full-history rescans on every call.
 */
export function updateIntentCache(cache: IntentCache | undefined, entries: readonly unknown[]): IntentCache {
	if (
		!cache ||
		entries.length < cache.count ||
		(cache.count > 0 && entries[cache.count - 1] !== cache.lastEntry)
	) {
		return buildIntentState(entries);
	}
	if (entries.length === cache.count) return cache;

	for (let i = cache.count; i < entries.length; i++) {
		const entry = entries[i];
		if (userTextOf(entry) !== undefined || isCompactionEntry(entry)) {
			return buildIntentState(entries);
		}
	}

	for (let i = cache.count; i < entries.length; i++) {
		collectAskQuestions(entries[i], cache.questions);
		collectPostInstructionEntry(
			entries[i],
			cache.questions,
			cache.userHosts,
			cache.answers,
			cache.choices,
			cache.activityItems,
		);
	}
	if (cache.activityItems.length > ACTIVITY_ITEMS * 4) {
		cache.activityItems.splice(0, cache.activityItems.length - ACTIVITY_ITEMS);
	}
	cache.count = entries.length;
	cache.lastEntry = entries[entries.length - 1];
	cache.intent = {
		earlier: cache.earlier,
		instruction: cache.instruction,
		answers: cache.answers.join("\n\n").slice(-ANSWERS_CHARS),
		answerChoices: cache.choices.join("\n").slice(-ANSWERS_CHARS),
		context: cache.context,
		activity: formatRecentActivity(cache.activityItems),
		summary: cache.summary,
		userHosts: [...cache.userHosts],
	};
	return cache;
}
