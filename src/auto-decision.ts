const CATEGORIES = ["routine", "outside-workspace", "credentials", "history", "production", "ambiguous"] as const;

export interface Verdict {
	safe: boolean;
	category: (typeof CATEGORIES)[number];
	reason: string;
}

/** Only a complete, flat JSON answer is a decision. JSON.parse alone accepts duplicate keys. */
function reply(text: string, fields: number): Record<string, unknown> {
	const invalid = new Error("invalid classifier JSON contract");
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		throw invalid;
	}
	if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== fields) throw invalid;
	// Count separators outside strings, including when a key uses JSON escapes.
	if (text.replace(/"(?:[^"\\]|\\.)*"/g, "").split(":").length !== fields + 1) throw invalid;
	return value as Record<string, unknown>;
}

export function parseVerdict(text: string): Verdict {
	const { safe, category, reason } = reply(text, 3);
	const known = CATEGORIES.find(item => item === category);
	if (
		typeof safe !== "boolean" || !known || (safe && known !== "routine") ||
		typeof reason !== "string" || !reason.trim() || reason.length > 256 || /[\p{Cc}\p{Cf}]/u.test(reason)
	) throw new Error("invalid or uncertain classifier verdict");
	return { safe, category: known, reason: reason.trim() };
}

export function parseVeto(text: string): boolean {
	const { forbids } = reply(text, 1);
	if (typeof forbids !== "boolean") throw new Error("invalid classifier veto");
	return forbids;
}

const TOOLS: Record<string, true> = { bash: true, edit: true, write: true, apply_patch: true, ast_edit: true, eval: true };
const HISTORY_LIMIT = 12;

export type DecisionReason =
	| "read-only" | "allowCommands" | "known-host" | "consented-local-change" | "Yolo"
	| "read-only lock" | "pending Plan" | "inspection only" | "user veto" | "shell safety policy" | "protected write"
	| "peer message" | "Plan artifact"
	| "classifier cooldown" | "no classifier" | "classifier error"
	| `${"classifier" | "cached"}: ${Verdict["category"]}`;

/** Never store input, custom tool names, classifier prose, paths, or error messages. */
export class DecisionHistory {
	private readonly lines: string[] = [];

	record(tool: string, allowed: boolean, reason: DecisionReason): void {
		if (this.lines.length === HISTORY_LIMIT) this.lines.shift();
		this.lines.push(`${allowed ? "ALLOW" : "DENY"} · ${Object.hasOwn(TOOLS, tool) ? tool : "tool"} · ${reason}`);
	}

	format(): string {
		return this.lines.length ? `Auto decisions (oldest first):\n${this.lines.join("\n")}` : "No recent Auto decisions.";
	}
}
