/**
 * Pure intent and context extraction from session entries for the auto-mode
 * classifier. Kept free of host imports so unit tests can run it directly.
 */

interface TaskScope {
	/** Last substantive request, not a bare continuation. */
	instruction: string;
	choices: string;
	permission: "requested" | "review" | "readonly" | "unclear";
}

export interface Intent {
	/** Earlier user messages and ask-form answers before the instruction, oldest first; the first user message is always kept. */
	earlier: string;
	/** Latest non-synthetic user message or skill prompt, clipped to INSTRUCTION_CHARS. */
	instruction: string;
	/** Effective task across follow-ups, including any applicable veto. */
	scope: TaskScope;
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
	return /(?:^|[=\s(,;])(?:no|n|deny|denied|reject|cancel|false|skip)\b|不允许|不同意|拒绝|不要|取消|不行|别|不可以|不修改/i.test(text);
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

const CONTINUATION =
	/^(?:(?:请|那就|好的?[，, ]*)?(?:继续(?:吧|一下|下去)?|接着来|接着做)|好|好的|行|可以|嗯|对|ok(?:ay)?|yes|yep|sure|go ahead|do it|(?:please )?(?:proceed|continue|carry on|keep going))[!！。. ]*$/i;

const READ_ONLY =
	/只(?:看|读|查|分析|解释|回答|说|审查|检查|评审)|仅(?:看|读|查|分析|解释|审查|检查|评审)|(?:别|不要|不许|禁止|无需|不用|不需要|暂时不|先不|不)(?:再|做任何|进行任何|直接)?(?:改(?:动|写)?|修改|动|写入|编辑|变更)(?:(?:任何|我的|这个|这些)?(?:文件|代码|东西|内容|项目|仓库))?(?:了|吧)?(?:[，。！？,;；.!?\s]|$)|保持原样|\b(?:read[- ]?only|dry[- ]?run|no (?:edits?|changes?|modifications?|writes?)|(?:just|only) (?:look|read|explain|review|check|analy[sz]e|describe|tell)|(?:don['’]?t|do not|never|without) (?:make (?:any )?changes|(?:chang|modif|edit|touch|writ)\w*(?: (?:anything|(?:any |the )?(?:files?|code)))?)(?=[.,!?\s;]|$))\b/i;

const REVIEW =
	/[?？]|为什么|怎么|如何|有没有|是否|什么|哪些|能否|能不能|可否|可以吗|有啥|看看|看下|看一下|分析|评审|审查|解释|建议|排查|检查|调研|讨论|评估|对比|失败了|\b(?:why|how|what|when|where|which|whether|should|could we|can we|is there|are there|review|inspect|check|look at|look into|investigate|explain|discuss|suggest|recommend|assess|analy[sz]e|diagnose|failed|failure)\b/i;

const CHANGE =
	/修改|改一下|改吧|改掉|改成|改为|改动|改好|更改|修复|修一下|修好|优化|更新|升级|重命名|重构|迁移|部署|新增|添加|实现|创建|写入|编辑|删除|删掉|清理|提交|安装|装一下|运行|执行|跑一下|跑起来|重启|复制|动手|搞定|弄好|帮我(?:改|修|装|写)|直接改|按.{0,10}(?:做|改|来)|\b(?:fix|apply|implement|change|edit|write|update|install|commit|delete|remove|rename|run|optimi[sz]e|create|add|modify|refactor|upgrade|deploy|migrate|restart|copy|patch|build)\b/i;

// In a mixed request ("review and fix", "先看看，再帮我改一下"), the
// implementation clause must stand on its own, not be the object of a question.
const DIRECT_CLAUSE =
	/(?:^|[，。；,;!！?？\n]|\b(?:and|then)\s+|然后|并且|并)\s*(?:(?:请|再|直接|帮我|给我|你){0,3}(?:改一下|改吧|修改|修复|修一下|优化|更新|安装|重构|实现|执行|添加)|(?:please\s+)?(?:fix|apply|implement|change|edit|update|install|commit|delete|run|optimi[sz]e|create|add|modify|refactor|build)\b)[^?？\n]*$/i;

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

function nextScope(previous: TaskScope, text: string): TaskScope {
	const prose = stripPastedNoise(text).replace(/\n\(invoked via skill "[^"]*"\)$/, "");
	if (CONTINUATION.test(prose)) {
		return previous.instruction ? previous : { ...previous, permission: "review" };
	}
	// Evaluate the complete prose before clipping either end for the model. A
	// question about a verb is not a request to perform it.
	let permission: TaskScope["permission"] = "unclear";
	if (READ_ONLY.test(prose)) permission = "readonly";
	else if (REVIEW.test(prose)) {
		permission = DIRECT_CLAUSE.test(prose) && !mayForbidWrites(prose) ? "unclear" : "review";
	} else if (CHANGE.test(prose) && !mayForbidWrites(prose)) permission = "requested";
	return { instruction: clipForVeto(text, INSTRUCTION_CHARS), choices: "", permission };
}

export function detectConsent(intent: Intent): boolean {
	return intent.scope.permission === "requested";
}

/** A continuation carries context, not blanket permission for a different target. */
export function canAllowTrustedChange(intent: Intent): boolean {
	return detectConsent(intent) && intent.instruction === intent.scope.instruction && !mayForbidWrites(intent.scope.instruction);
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

interface AskAnswer {
	question: string;
	choices: string;
	permission?: "requested" | "readonly";
}

/** Only submitted, visible choices count. Timeouts submit defaults, not consent. */
function askAnswer(message: Record<string, unknown>, questions: Map<string, string>): AskAnswer | undefined {
	if (message.role !== "toolResult" || message.toolName !== "ask" || message.isError) return;
	const details = message.details as { timedOut?: boolean; answers?: { name: string; question: string; answer: string }[] } | undefined;
	const result = textOf(message);
	if (details?.timedOut || !/^\s*User answers:/i.test(result)) return;
	const body = result.replace(/^\s*User answers:\s*/i, "").split(/\nOption notes:/, 1)[0];
	let parsed: unknown;
	try {
		parsed = JSON.parse(body);
	} catch {
		return;
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
	const html = typeof message.toolCallId === "string" ? (questions.get(message.toolCallId) ?? "") : "";
	const question = stripHtml(html);
	const entries = Object.entries(parsed);
	const lines: string[] = [];
	let permission: AskAnswer["permission"];
	for (const [name, raw] of entries) {
		const field = details?.answers?.find(answer => answer.name === name);
		if (details?.answers && !field) continue; // hidden control
		const values = Array.isArray(raw) ? raw.map(String) : [String(raw)];
		const selected = values.map(value => {
			const label = field?.answer || optionLabel(html, name, value);
			return label && label !== value ? `${value} (${label})` : value;
		}).join(", ");
		if (!selected.trim()) continue;
		lines.push(`${name} = ${selected}`);
		// Do not read a field name ("allow = no") or an unselected option as a yes.
		const subject = field?.question || (entries.length === 1 ? stripHtml(html.split(/<(?:input|select|textarea)\b/i, 1)[0]) : "");
		const changes = CHANGE.test(`${name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ")} ${subject}`);
		const inspection = /检查|查阅|查看|只读|分析|评审|看下|看看|\b(?:inspect|review|check|explain|read)\b/i.test(subject);
		if (READ_ONLY.test(selected) || (isNegativeChoice(selected) && (changes || /^(?:allow|approve|permission)$/i.test(name)))) {
			permission = "readonly";
		} else if (
			permission !== "readonly" && !isNegativeChoice(selected) && !mayForbidWrites(selected) &&
			(CHANGE.test(selected) || (changes && !inspection && isPositiveChoice(selected) && !READ_ONLY.test(subject)))
		) {
			permission = "requested";
		}
	}
	if (lines.length) return { question, choices: lines.join("; "), permission };
}

function answeredScope(scope: TaskScope, answer: AskAnswer): TaskScope {
	return {
		...scope,
		choices: clipForVeto(scope.choices ? `${scope.choices}\n${answer.choices}` : answer.choices, ANSWERS_CHARS),
		// A later form only speaks for its own question, never lifting an existing ban.
		permission: scope.permission === "readonly" ? "readonly" : answer.permission ?? scope.permission,
	};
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

function collectActivity(entry: unknown, activityItems: string[]): void {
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
	}
}

function formatRecentActivity(activityItems: readonly string[]): string {
	const recent = activityItems.slice(-ACTIVITY_ITEMS);
	while (recent.length > 0 && recent.join("\n").length > ACTIVITY_CHARS) {
		recent.shift();
	}
	return recent.join("\n");
}

function isEntryType(entry: unknown, type: string): boolean {
	return typeof entry === "object" && entry !== null && "type" in entry && entry.type === type;
}

export interface IntentCache {
	count: number;
	lastEntry: unknown;
	instructionAt: number;
	activityItems: string[];
	intent: Intent;
}

function buildIntentState(entries: readonly unknown[]): IntentCache {
	const start = entries.findLastIndex(entry => isEntryType(entry, "reset_boundary")) + 1;
	const questions = new Map<string, string>();
	const userHosts = new Set<string>();
	let instructionAt = -1;
	let instruction = "";
	let scope: TaskScope = { instruction: "", choices: "", permission: "unclear" };
	const answers: string[] = [];
	const choices: string[] = [];
	const activityItems: string[] = [];
	for (let i = start; i < entries.length; i++) {
		const entry = entries[i];
		const text = userTextOf(entry);
		if (text !== undefined) {
			for (const host of extractHosts(text)) userHosts.add(host);
			instructionAt = i;
			scope = nextScope(scope, text);
			instruction = clipForVeto(text, INSTRUCTION_CHARS);
			answers.length = choices.length = 0;
			continue;
		}
		collectAskQuestions(entry, questions);
		const message = messageRecordOf(entry);
		const answer = message && askAnswer(message, questions);
		if (!answer) continue;
		if (isPositiveChoice(answer.choices)) {
			for (const host of extractHosts(answer.question)) userHosts.add(host);
		}
		scope = answeredScope(scope, answer);
		answers.push(`QUESTION (agent-written): ${answer.question.slice(0, QUESTION_CHARS)}\nUSER ANSWER: ${answer.choices}`);
		choices.push(answer.choices);
	}
	for (let i = Math.max(start, instructionAt + 1); i < entries.length; i++) collectActivity(entries[i], activityItems);

	const earlierItems: string[] = [];
	const collectedEarlierIndices = new Set<number>();
	let earlierUsed = 0;
	for (let i = instructionAt - 1; i >= start; i--) {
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
		const answer = message && askAnswer(message, questions);
		if (answer) {
			const item = `USER ANSWER (to agent question: ${answer.question.slice(0, 200)}): ${answer.choices}`;
			const clipped = item.slice(0, Math.min(EARLIER_MESSAGE_CHARS, EARLIER_CHARS - earlierUsed));
			if (!clipped) continue;
			earlierUsed += clipped.length;
			collectedEarlierIndices.add(i);
			earlierItems.unshift(clipped);
		}
	}
	for (let i = start; i < instructionAt; i++) {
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
	for (let i = instructionAt - 1; i >= start; i--) {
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
	for (let i = entries.length - 1; i >= start; i--) {
		const entry = entries[i];
		if (!isEntryType(entry, "compaction")) continue;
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
		scope,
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

/** Branch entries are immutable; some host views re-wrap them between reads. */
export function extendsBranch(cache: IntentCache, entries: readonly unknown[]): boolean {
	if (!cache.count) return true;
	const last = entries[cache.count - 1];
	const prior = cache.lastEntry;
	return entries.length >= cache.count && (last === prior || (
		!!last && typeof last === "object" && "id" in last && typeof last.id === "string" &&
		!!prior && typeof prior === "object" && "id" in prior && last.id === prior.id
	));
}

/**
 * Incrementally update a cached `Intent` when entries are only appended since
 * the previous tool call, avoiding O(N) full-history rescans on every call.
 */
export function updateIntentCache(cache: IntentCache | undefined, entries: readonly unknown[]): IntentCache {
	if (!cache || !extendsBranch(cache, entries)) return buildIntentState(entries);
	if (entries.length === cache.count) return cache;

	for (let i = cache.count; i < entries.length; i++) {
		const entry = entries[i];
		const message = messageRecordOf(entry);
		if (userTextOf(entry) !== undefined || isEntryType(entry, "compaction") || isEntryType(entry, "reset_boundary") ||
			(message?.role === "toolResult" && message.toolName === "ask")) {
			return buildIntentState(entries);
		}
	}

	const previousActivity = cache.activityItems.length;
	for (let i = cache.count; i < entries.length; i++) collectActivity(entries[i], cache.activityItems);
	cache.count = entries.length;
	cache.lastEntry = entries[entries.length - 1];
	if (cache.activityItems.length === previousActivity) return cache;
	if (cache.activityItems.length > ACTIVITY_ITEMS * 4) {
		cache.activityItems.splice(0, cache.activityItems.length - ACTIVITY_ITEMS);
	}
	cache.intent = { ...cache.intent, activity: formatRecentActivity(cache.activityItems) };
	return cache;
}
