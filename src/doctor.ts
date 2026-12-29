import type { ExtensionAPI, ExtensionCommandContext, Keybinding, KeybindingsManager } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";
import { nativeRendering } from "@oh-my-pi/pi-tui";
import { truncate, wrap } from "@oh-my-pi/pi-tui/text/width";
import { resolveClassifierModel } from "./classifier";
import { classifierReport, modeReport } from "./doctor-report";
import { viewKeys } from "./ui";

function shortcutReport(pi: ExtensionAPI, keys: KeybindingsManager, doubleEscape: unknown): string[] {
	// getShortcutConflict reports Shift+Tab as reserved, masking real owners.
	// The UI factory receives the session keymap, with profile remaps and yielding defaults applied.
	const actions = Object.keys(pi.pi.KEYBINDINGS) as Keybinding[];
	const lines = [`app.plan.toggle: ${keys.keysFor("app.plan.toggle").join(", ") || "unbound"}.`];
	const chords = [
		["shift+tab", "Shift+Tab"], ["shift+up", "Shift+Up"], ["shift+down", "Shift+Down"], ["f20", "F20 (composer probe)"],
	] as const;
	for (const [chord, label] of chords) {
		const holders: string[] = actions.filter(id => !id.startsWith("tui.select.") && keys.matchesId(chord, id));
		const conflict = pi.getShortcutConflict?.(chord);
		if (conflict?.kind === "extension") holders.push("another extension");
		if (conflict?.kind === "reserved" && (chord === "shift+up" || chord === "shift+down")) holders.push("reserved host shortcut");
		if (chord === "f20" && !holders.length) continue;
		lines.push(`${label}: ${holders.length ? `overlap with ${holders.join(", ")}` : "no host binding found"}.`);
		if (holders.includes("app.plan.toggle")) lines.push("  Remap app.plan.toggle, e.g. Alt+Shift+P.");
		if (holders.includes("app.thinking.cycle")) lines.push("  Free the chord with app.thinking.cycle: [].");
		if (holders.includes("app.message.dequeue")) lines.push("  Keep app.message.dequeue on Alt+Up only.");
	}
	if (!keys.matchesId("enter", "tui.input.submit")) lines.push("Restore Enter in tui.input.submit for /checkpoint and /sessions-view shortcuts.");
	if (keys.matchesId("alt+a", "app.agents.hub")) lines.push("Alt+A overlaps app.agents.hub intentionally on an empty composer.");
	const action = doubleEscape === "none" || doubleEscape === "rewind" || doubleEscape === "tree" ? doubleEscape : "unknown";
	lines.push(`Esc Esc: Workbench /checkpoint when empty and idle; doubleEscapeAction: ${action}.`);
	if (!keys.matchesId("escape", "app.interrupt")) lines.push("  Host interrupt is remapped; its double-tap follows app.interrupt.");
	else if (action === "tree" || action === "rewind") lines.push("  Set doubleEscapeAction: none to avoid the competing host gesture.");
	return lines;
}

function classifierLines(pi: ExtensionAPI, ctx: ExtensionCommandContext): string[] {
	const guard = pi.pi.settings.getModelRole("guard");
	// The classifier resolves through the live session, not just the configured guard string.
	// Never fetch a key (which can run a command or refresh OAuth), nor print a provider error.
	let choice;
	try {
		choice = resolveClassifierModel(ctx);
	} catch {
		return classifierReport(guard, "failed", undefined);
	}
	let available;
	try {
		if (choice) available = ctx.models.list();
	} catch {
		// An unavailable registry is not the same as an empty authenticated list.
		return classifierReport(guard, choice, undefined);
	}
	return classifierReport(guard, choice, available);
}

export function registerDoctor(pi: ExtensionAPI): void {
	pi.registerCommand("workbench", {
		description: "Run /workbench doctor to inspect modes, shortcuts and classifier availability",
		getArgumentCompletions: prefix => "doctor".startsWith(prefix) ? [{ value: "doctor", label: "doctor" }] : null,
		handler: async (args, ctx) => {
			if (args.trim() !== "doctor") return ctx.ui.notify("Usage: /workbench doctor", "info");
			if (ctx.mode !== "tui" || !ctx.hasUI || typeof ctx.ui.custom !== "function") {
				ctx.ui.notify(`omp ${pi.pi.VERSION}: run /workbench doctor in an interactive TUI to check the live keymap.`, "warning");
				return;
			}
			const setting = (id: string) => lookup(id)?.get(pi.pi.settings);
			const capabilities = [
				["composer keys", ctx.ui.composer?.addKeyHandler], ["terminal input", ctx.ui.onTerminalInput],
				["status", ctx.ui.setStatus], ["mode control", ctx.sessionModes?.set],
				["session switch", ctx.switchSession], ["tree navigation", ctx.navigateTree],
			] as const;
			const host = [capabilities.map(([name, fn]) => `${name}: ${typeof fn === "function" ? "yes" : "missing"}`).join(" · ")];
			for (const id of ["extensionHandlers.modeControl", "plan.enabled", "extensionRenderers.assistantText"]) {
				const value = setting(id);
				if (value !== true) host.push(`  Check ${id}: ${value === false ? "disabled" : "unknown"}.`);
			}
			const title = `Workbench doctor · omp ${pi.pi.VERSION} · ${nativeRendering() ? "Tern" : "ANSI"}`;
			const display = modeReport({
				bar: setting("composer.bar"), hooks: setting("statusLine.showHookStatus"),
				preset: setting("statusLine.preset"), left: setting("statusLine.leftSegments"), right: setting("statusLine.rightSegments"),
			});
			const classifier = classifierLines(pi, ctx);
			await ctx.ui.custom<void>((ui, theme, keys, done) => {
				const heading = (text: string) => theme.bold(theme.fg("accent", text));
				const lines = [
					heading("Host APIs"), ...host,
					heading("Mode labels"), ...display,
					heading("Shortcuts · remap overlaps in keybindings.yml"),
					...shortcutReport(pi, keys, setting("doubleEscapeAction")),
					heading("Auto classifier"), ...classifier,
				];
				let offset = 0;
				let height = 1;
				let width = 0;
				let rows: string[] = [];
				return {
					render(columns: number) {
						if (columns !== width) {
							width = columns;
							rows = lines.flatMap(line => wrap(line, Math.max(1, columns)));
						}
						height = Math.max(1, ui.size().rows - 2);
						offset = Math.max(0, Math.min(offset, rows.length - height));
						const footer = rows.length > height ? `Esc close · ↑/↓ or PgUp/PgDn scroll · ${offset + 1}/${rows.length}` : "Esc or Enter to close";
						return [theme.bold(truncate(title, columns)), ...rows.slice(offset, offset + height), theme.fg("dim", truncate(footer, columns))];
					},
					handleInput(data: string) {
						for (const { id } of viewKeys(data)) {
							if (id === "escape" || id === "enter" || id === "q" || id === "ctrl+c") return done();
							if (id === "up") offset--;
							else if (id === "down") offset++;
							else if (id === "pageup") offset -= height;
							else if (id === "pagedown") offset += height;
							else continue;
							ui.requestRender();
						}
					},
				};
			}, { overlay: true, fullscreen: true });
		},
	});
}
