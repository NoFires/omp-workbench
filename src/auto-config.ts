import { statSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve } from "node:path";

/**
 * User-editable config for auto mode (`~/.omp/agent/auto-mode.json` or
 * `$OMP_AUTO_MODE_CONFIG`), cached by path + mtime so edits take effect on
 * the next tool call without restarting omp.
 */

export interface AutoConfig {
	trustedPaths: string[];
	trustedSshHosts: string[];
	allowCommands: string[];
	notes: string;
	path: string;
	error?: string;
}

const NOTES_CHARS = 1500;

interface CacheEntry {
	path: string;
	mtimeMs: number;
	config: AutoConfig;
}

let cached: CacheEntry | undefined;

export function configPath(): string {
	const fromEnv = process.env.OMP_AUTO_MODE_CONFIG?.trim();
	return fromEnv || join(homedir(), ".omp", "agent", "auto-mode.json");
}

function emptyConfig(path: string, error?: string): AutoConfig {
	return error
		? { trustedPaths: [], trustedSshHosts: [], allowCommands: [], notes: "", path, error }
		: { trustedPaths: [], trustedSshHosts: [], allowCommands: [], notes: "", path };
}

function normalizeTrustedPaths(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const home = resolve(homedir());
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed) continue;
		let expanded: string;
		if (trimmed === "~" || trimmed.startsWith("~/")) {
			expanded = join(home, trimmed.slice(1));
		} else if (isAbsolute(trimmed)) {
			expanded = trimmed;
		} else {
			continue;
		}
		const abs = resolve(expanded);
		// Reject `/` and the home directory itself as too broad.
		if (abs === parse(abs).root || abs === home) continue;
		if (seen.has(abs)) continue;
		seen.add(abs);
		out.push(abs);
	}
	return out;
}

function normalizeSshHosts(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	const seen = new Set<string>();
	const out: string[] = [];
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (!trimmed || seen.has(trimmed)) continue;
		seen.add(trimmed);
		out.push(trimmed);
	}
	return out;
}

function parseAutoConfig(raw: string, path: string): AutoConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		return emptyConfig(path, error instanceof Error ? error.message : String(error));
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return emptyConfig(path, "config root must be a JSON object");
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.trustedPaths !== undefined && !Array.isArray(obj.trustedPaths)) {
		return emptyConfig(path, "trustedPaths must be an array");
	}
	if (obj.trustedSshHosts !== undefined && !Array.isArray(obj.trustedSshHosts)) {
		return emptyConfig(path, "trustedSshHosts must be an array");
	}
	if (obj.allowCommands !== undefined && !Array.isArray(obj.allowCommands)) {
		return emptyConfig(path, "allowCommands must be an array");
	}
	if (obj.notes !== undefined && typeof obj.notes !== "string") {
		return emptyConfig(path, "notes must be a string");
	}
	return {
		trustedPaths: normalizeTrustedPaths(obj.trustedPaths),
		trustedSshHosts: normalizeSshHosts(obj.trustedSshHosts),
		allowCommands: normalizeSshHosts(obj.allowCommands),
		notes: typeof obj.notes === "string" ? obj.notes.trim().slice(0, NOTES_CHARS) : "",
		path,
	};
}

export function loadAutoConfig(path = configPath()): AutoConfig {
	let mtimeMs: number;
	try {
		mtimeMs = statSync(path).mtimeMs;
	} catch (error) {
		const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
		if (code === "ENOENT") {
			if (cached?.path === path) cached = undefined;
			return emptyConfig(path);
		}
		return emptyConfig(path, error instanceof Error ? error.message : String(error));
	}
	if (cached && cached.path === path && cached.mtimeMs === mtimeMs) {
		return cached.config;
	}
	let config: AutoConfig;
	try {
		config = parseAutoConfig(readFileSync(path, "utf8"), path);
	} catch (error) {
		config = emptyConfig(path, error instanceof Error ? error.message : String(error));
	}
	cached = { path, mtimeMs, config };
	return config;
}

function isInside(abs: string, base: string): boolean {
	const rel = relative(resolve(base), abs);
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function insideTrusted(abs: string, cwd: string, trusted: readonly string[]): boolean {
	const resolvedAbs = resolve(abs);
	if (isInside(resolvedAbs, cwd)) return true;
	return trusted.some(dir => isInside(resolvedAbs, dir));
}
