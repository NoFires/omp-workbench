import { redactSecrets } from "./redact.ts";

/** Effective registry values; an absent setting on another host is not an empty segment list. */
interface DisplaySettings {
	bar: unknown;
	preset: unknown;
	left: unknown;
	right: unknown;
	hooks: unknown;
}

function segment(items: unknown, name: string): boolean | undefined {
	return Array.isArray(items) ? items.includes(name) : undefined;
}

function statusSource(inBar: boolean | undefined, hooks: unknown, native: boolean): string {
	if (inBar) return !native && hooks === true ? "segment + footer (duplicate)" : "segment";
	if (hooks === true) return native ? "hook fallback" : "footer";
	return inBar === false && hooks === false ? "hidden" : "unknown";
}

/** In omp 19.8 the built-in status presets all contain mode and none contain status.
 * Stored segment overrides apply only to custom. Tern uses composer.bar instead. */
export function modeReport({ bar, preset, left, right, hooks }: DisplaySettings): string[] {
	const nativeMode = segment(bar, "mode");
	const nativeStatus = segment(bar, "status");
	const builtIn = ["default", "minimal", "compact", "full", "nerd", "ascii"].some(id => preset === id);
	const has = (name: string) => {
		if (builtIn) return name === "mode";
		if (preset !== "custom") return undefined;
		const a = segment(left, name);
		const b = segment(right, name);
		if (a || b) return true;
		return a === false && b === false ? false : undefined;
	};
	const ansiMode = has("mode");
	const ansiStatus = has("status");
	const mode = (shown: boolean | undefined) => shown === undefined ? "unknown" : shown ? "segment" : "hidden";
	const lines = [
		"mode = Plan; status = Auto, Yolo and Read-only. Narrow bars may clip labels.",
		`Tern composer.bar: mode: ${mode(nativeMode)}; status: ${statusSource(nativeStatus, hooks, true)}.`,
	];
	const missing: string[] = [];
	if (nativeMode === false) missing.push("mode");
	if (nativeStatus === false) missing.push("status");
	if (missing.length) lines.push(`  Add ${missing.join(" and ")} near the start of composer.bar for explicit labels.`);
	lines.push(
		`ANSI statusLine.preset: ${builtIn || preset === "custom" ? preset : "unknown"}; showHookStatus: ${typeof hooks === "boolean" ? hooks : "unknown"}.`,
		`  mode: ${mode(ansiMode)}; status: ${statusSource(ansiStatus, hooks, false)}.`,
	);
	if (ansiMode === false) lines.push("  Add mode to statusLine.leftSegments.");
	if (ansiStatus === false && hooks === false) lines.push("  Set statusLine.showHookStatus: true or add status to a custom preset.");
	if (ansiStatus && hooks === true) lines.push("  Remove the custom status segment to keep just the footer.");
	return lines;
}

interface ModelId {
	provider: string;
	id: string;
}

/** Never print raw settings, provider URLs, auth objects, or resolver errors. */
function modelLabel(id: string): string {
	if (id.length > 160 || !/^(?:@[\w.-]+|[\w.+-]+(?:\/[\w@.+:-]+)+)$/.test(id)) return "(identifier omitted)";
	return redactSecrets(id);
}

export function classifierReport(
	guard: string | undefined,
	choice: { role: string; model: ModelId } | "failed" | undefined,
	available: readonly ModelId[] | undefined,
): string[] {
	const lines = [`modelRoles.guard: ${guard ? modelLabel(guard) : "not set"}.`];
	if (choice === "failed" || !choice) {
		const reason = choice === "failed" ? "Classifier resolution failed" : "No classifier resolved";
		lines.push(`${reason}. Set modelRoles.guard to a model from /model.`);
		return lines;
	}
	const { role, model } = choice;
	const id = modelLabel(`${model.provider}/${model.id}`);
	lines.push(`${role === "@guard" ? role : `@guard unresolved; fallback ${role}`} → ${id}`);
	if (!available) lines.push("Authenticated list unavailable; check /model and /login.");
	else if (available.some(m => m.provider === model.provider && m.id === model.id)) {
		lines.push("Listed by omp as authenticated (includes keyless models).");
	} else lines.push("Not in omp's authenticated list. Check /login or change modelRoles.guard.");
	lines.push("Remote health and quota unverified; no model or network probe.");
	return lines;
}
