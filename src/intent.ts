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

/**
 * Extract the latest user instruction (including skill invocations), any `ask`
 * answers and agent activity after it, earlier conversation context, and the
 * latest compaction summary.
 */
export function buildIntent(entries: readonly unknown[]): Intent {
	const questions = new Map<string, string>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message") continue;
		if (!("message" in entry) || typeof entry.message !== "object" || entry.message === null) continue;
		const message = entry.message as Record<string, unknown>;
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			const b = block as Record<string, unknown>;
			if (b.type !== "toolCall" || b.name !== "ask" || typeof b.id !== "string") continue;
			const args = (typeof b.arguments === "object" && b.arguments !== null ? b.arguments : {}) as Record<string, unknown>;
			questions.set(b.id, typeof args.html === "string" ? args.html : JSON.stringify(args));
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
		const entry = entries[i];
		if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "message") continue;
		if (!("message" in entry) || typeof entry.message !== "object" || entry.message === null) continue;
		const message = entry.message as Record<string, unknown>;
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
			if (lines.length === 0) continue;
			answers.push(`QUESTION (agent-written): ${stripHtml(html).slice(0, QUESTION_CHARS)}\nUSER ANSWER: ${lines.join("; ")}`);
			choices.push(lines.join("; "));
		}
	}

	const recentActivity = activityItems.slice(-ACTIVITY_ITEMS);
	while (recentActivity.length > 0 && recentActivity.join("\n").length > ACTIVITY_CHARS) {
		recentActivity.shift();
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
		if (
			typeof entry === "object" &&
			entry !== null &&
			"type" in entry &&
			entry.type === "message" &&
			"message" in entry &&
			typeof entry.message === "object" &&
			entry.message !== null
		) {
			const message = entry.message as Record<string, unknown>;
			if (message.role === "toolResult" && message.toolName === "ask" && !message.isError) {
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
		const entry = entries[i];
		if (
			typeof entry !== "object" ||
			entry === null ||
			!("type" in entry) ||
			entry.type !== "message" ||
			!("message" in entry) ||
			typeof entry.message !== "object" ||
			entry.message === null ||
			!("role" in entry.message) ||
			entry.message.role !== "assistant"
		) {
			continue;
		}
		const text = textOf(entry.message).trim();
		if (!text || !isSubstantive(text)) continue;
		const clipped = text.slice(0, Math.min(MESSAGE_CHARS, CONTEXT_CHARS - used));
		used += clipped.length;
		context.unshift(`AGENT: ${clipped}`);
	}

	let summary = "";
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		if (typeof entry !== "object" || entry === null || !("type" in entry) || entry.type !== "compaction") continue;
		if ("summary" in entry && typeof entry.summary === "string") {
			summary = entry.summary.trim().slice(0, SUMMARY_CHARS);
			break;
		}
	}

	return {
		earlier: earlierItems.join("\n\n"),
		instruction,
		answers: answers.join("\n\n").slice(-ANSWERS_CHARS),
		answerChoices: choices.join("\n").slice(-ANSWERS_CHARS),
		context: context.join("\n\n"),
		activity: recentActivity.join("\n"),
		summary,
	};
}
