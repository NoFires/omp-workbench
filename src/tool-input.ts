import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** The parts of a `tool_call` event the gates read. */
export interface ToolCall {
	toolName: string;
	toolCallId: string;
	input: unknown;
}

function field(input: unknown, key: string): unknown {
	return typeof input === "object" && input !== null && key in input
		? (input as Record<string, unknown>)[key]
		: undefined;
}

export function stringField(input: unknown, key: string): string | undefined {
	const value = field(input, key);
	return typeof value === "string" ? value : undefined;
}

export function bashCommand(call: ToolCall): string | undefined {
	return call.toolName === "bash" ? stringField(call.input, "command") : undefined;
}

function addPath(paths: Set<string>, value: unknown): void {
	if (typeof value !== "string") return;
	const trimmed = value.trim();
	if (!trimmed || /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return;
	paths.add(trimmed);
}

function unquote(value: string): string {
	const trimmed = value.trim();
	if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
		try {
			const parsed: unknown = JSON.parse(trimmed);
			if (typeof parsed === "string") return parsed;
		} catch {
			return trimmed.slice(1, -1);
		}
	}
	if (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) {
		return trimmed.slice(1, -1);
	}
	return trimmed;
}

/**
 * Extract target paths from a `magic`-mode edit payload (`# path` headers
 * outside fenced code blocks). Only called when no structured patch syntax
 * matched and the first non-blank line opens a `# path` section.
 */
function parseMagicPaths(patch: string, paths: Set<string>): void {
	const lines = patch.split(/\r?\n/);
	const firstNonEmpty = lines.find(line => line.trim() !== "");
	if (!firstNonEmpty || !firstNonEmpty.startsWith("# ")) return;
	let inFence = false;
	for (const line of lines) {
		if (/^```/.test(line.trimStart())) {
			inFence = !inFence;
			continue;
		}
		if (!inFence && line.startsWith("# ")) {
			addPath(paths, unquote(line.slice(2)));
		}
	}
}

/**
 * Every file a `write`/`edit`/`apply_patch`/`ast_edit` call targets.
 * Covers all omp edit wire contracts:
 * - `replace` / `patch`: `path`, `file_path`, `filePath`, `edits[].rename`
 * - `sloppy` (default in omp 19.5+): `@@:open <path>` (incl. JSON-quoted paths)
 * - `hashline`: `[PATH#TAG]` and `MV <dest>`
 * - `apply_patch`: `*** Add|Update|Delete File:` and `*** Move to:`
 * - `magic`: `# <path>` section headers outside code fences
 * - `ast_edit`: `paths` array
 */
export function toolPaths(call: ToolCall): string[] {
	const paths = new Set<string>();
	if (call.toolName === "ast_edit") {
		const targets = field(call.input, "paths");
		if (Array.isArray(targets)) for (const target of targets) addPath(paths, target);
		return [...paths];
	}
	if (call.toolName !== "edit" && call.toolName !== "write" && call.toolName !== "apply_patch") return [];
	addPath(paths, field(call.input, "path"));
	addPath(paths, field(call.input, "file_path"));
	addPath(paths, field(call.input, "filePath"));
	if (call.toolName === "write") return [...paths];

	const edits = field(call.input, "edits");
	if (Array.isArray(edits)) {
		for (const edit of edits) addPath(paths, field(edit, "rename"));
	}
	const patch = field(call.input, "input");
	if (typeof patch !== "string") return [...paths];

	const before = paths.size;
	for (const match of patch.matchAll(/^@@:open[ \t]+(.+?)\s*$/gm)) addPath(paths, unquote(match[1] ?? ""));
	for (const match of patch.matchAll(/^\[(.+)#[0-9a-f]{4}\]\s*$/gim)) addPath(paths, match[1]);
	for (const match of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/gim)) addPath(paths, match[1]);
	for (const match of patch.matchAll(/^\*\*\* Move to:\s*(.+?)\s*$/gim)) addPath(paths, match[1]);
	for (const match of patch.matchAll(/^MV\s+(.+?)\s*$/gim)) addPath(paths, unquote(match[1] ?? ""));
	if (call.toolName === "edit" && paths.size === before) {
		parseMagicPaths(patch, paths);
	}
	return [...paths];
}

export function absolutePath(raw: string, cwd: string): string {
	const expanded = raw === "~" || raw.startsWith("~/") ? join(homedir(), raw.slice(1)) : raw;
	return isAbsolute(expanded) ? resolve(expanded) : resolve(cwd, expanded);
}

export function insideWorkspace(abs: string, cwd: string): boolean {
	const rel = relative(cwd, abs);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
