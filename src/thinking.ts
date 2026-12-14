import * as fs from "node:fs";
import * as path from "node:path";
import { getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { lookup } from "@oh-my-pi/pi-coding-agent/config/registry";

/**
 * Shift+Up / Shift+Down step the thinking level with a notification on each
 * press. omp's built-in `app.thinking.cycle` is unbound in keybindings.yml: it
 * changes the level silently and its `auto` slot cannot be selected through
 * `pi.setThinkingLevel` (verified: the call is ignored at runtime).
 *
 * Levels come from the active model: `["off", ...getSupportedEfforts(model)]`.
 * For a model supporting low/high/max that is off → low → high → max → off.
 *
 * Replies are drawn opening with `↳ <first sentence of the model's thinking>`.
 * Display only, through an assistant text renderer: the session, /export and
 * the model context keep the reply as written. (Writing the line into the reply
 * taught the model to emit `↳` lines itself.) Renderers need
 * `extensionRenderers.assistantText`; it is switched on for the process unless
 * the user configured it. `↳` lines already in history are stripped from what
 * the model sees.
 */

const ARROW_LINE = /^↳ [^\n]*(?:\n+|$)/;

const WORKBENCH_KEYBINDING_DEFAULTS: ReadonlyArray<readonly [string, string]> = [
	["app.plan.toggle", "Alt+Shift+P"],
	["app.thinking.cycle", "[]"],
	["app.message.dequeue", "Alt+Up"],
];

/**
 * Append missing workbench keybinding overrides to keybindings.yml/yaml/json so
 * built-in bindings (e.g. app.message.dequeue on shift+up, app.thinking.cycle on
 * shift+tab) do not conflict with omp-workbench. Existing user entries are never overwritten.
 */
export function ensureWorkbenchKeybindings(agentDir: string = getAgentDir()): { path: string; added: string[] } | undefined {
	try {
		const candidates = ["keybindings.yml", "keybindings.yaml", "keybindings.json"].map(name =>
			path.join(agentDir, name),
		);
		const existingPath = candidates.find(file => fs.existsSync(file));
		const targetPath = existingPath ?? candidates[0];

		if (targetPath.endsWith(".json")) {
			const raw = fs.readFileSync(targetPath, "utf8");
			const parsed = JSON.parse(raw) as Record<string, unknown>;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
			const added: string[] = [];
			for (const [key, value] of WORKBENCH_KEYBINDING_DEFAULTS) {
				if (!(key in parsed)) {
					parsed[key] = value === "[]" ? [] : value;
					added.push(key);
				}
			}
			if (added.length === 0) return { path: targetPath, added };
			fs.writeFileSync(targetPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
			return { path: targetPath, added };
		}

		const existingText = existingPath ? fs.readFileSync(targetPath, "utf8") : "";
		const missing: string[] = [];
		const added: string[] = [];
		for (const [key, value] of WORKBENCH_KEYBINDING_DEFAULTS) {
			const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			const pattern = new RegExp(`^\\s*["']?${escaped}["']?\\s*:`, "m");
			if (!pattern.test(existingText)) {
				missing.push(`${key}: ${value}`);
				added.push(key);
			}
		}
		if (missing.length === 0) return { path: targetPath, added };
		fs.mkdirSync(agentDir, { recursive: true });
		const prefix = existingText.length === 0 ? "" : existingText.endsWith("\n") ? "\n" : "\n\n";
		const block = `# Added by omp-workbench to resolve shortcut conflicts\n${missing.join("\n")}\n`;
		fs.writeFileSync(targetPath, `${existingText}${prefix}${block}`, "utf8");
		return { path: targetPath, added };
	} catch {
		return undefined;
	}
}

function thinkingPreview(text: string): string | undefined {
	const clean = text.replace(/\s+/g, " ").trim();
	if (clean.length < 40) return undefined;
	const sentence = clean.match(/^.*?[。！？.!?](?:\s|$)/u)?.[0]?.trim() ?? clean;
	return sentence.length > 180 ? `${sentence.slice(0, 179)}…` : sentence;
}

export function registerThinking(pi: ExtensionAPI): void {
	pi.on("session_start", (_event, ctx) => {
		let repaired: { path: string; added: string[] } | undefined;
		for (const chord of ["shift+up", "shift+down"]) {
			const conflict = pi.getShortcutConflict(chord);
			if (!conflict) continue;
			if (conflict.kind === "keybinding" && repaired === undefined) {
				repaired = ensureWorkbenchKeybindings();
			}
			const detail =
				conflict.kind === "keybinding" && repaired && repaired.added.length > 0
					? ` (auto-updated ${path.basename(repaired.path)}; restart omp to apply)`
					: "";
			ctx.ui.notify(`thinking-keys: ${chord} is held by ${conflict.kind}${detail}`, "warning");
		}
	});

	const step = (ctx: ExtensionContext, delta: 1 | -1): void => {
		const model = ctx.models.current();
		if (!model?.reasoning) {
			ctx.ui.notify("thinking: model has no reasoning effort", "warning");
			return;
		}
		const levels: Parameters<typeof pi.setThinkingLevel>[0][] = ["off", ...getSupportedEfforts(model)];
		const current = pi.getThinkingLevel() ?? "off";
		const index = levels.indexOf(current);
		const next =
			delta > 0
				? levels[index < 0 ? 0 : (index + 1) % levels.length]
				: levels[index <= 0 ? levels.length - 1 : index - 1];
		pi.setThinkingLevel(next);
		ctx.ui.notify(`thinking: ${next}`, "info");
	};

	pi.registerShortcut("shift+up", {
		description: "Raise the thinking level",
		handler: ctx => step(ctx, 1),
	});
	pi.registerShortcut("shift+down", {
		description: "Lower the thinking level",
		handler: ctx => step(ctx, -1),
	});

	try {
		const renderers = lookup("extensionRenderers.assistantText");
		if (renderers && !renderers.isConfigured(pi.pi.settings)) renderers.override(pi.pi.settings, true);
	} catch {
		// Registry unavailable: replies draw without the preview.
	}

	pi.registerAssistantTextRenderer(({ message, contentIndex, text }) => {
		const blocks = message.content;
		// Only the reply's first text block, and only when this segment indexes the whole reply.
		if (blocks[contentIndex]?.type !== "text") return undefined;
		let thinking = "";
		for (let i = 0; i < contentIndex; i++) {
			const block = blocks[i];
			if (block.type === "text" && block.text.trim()) return undefined;
			if (block.type === "thinking") thinking += ` ${block.thinking}`;
		}
		const preview = thinkingPreview(thinking);
		return preview ? `↳ ${preview}\n\n${text}` : undefined;
	});

	pi.on("context", event => {
		let changed = false;
		const messages = event.messages.map(message => {
			if (message.role !== "assistant" || !Array.isArray(message.content)) return message;
			const index = message.content.findIndex(block => block.type === "text" && block.text.trim() !== "");
			const block = message.content[index];
			if (block?.type !== "text" || !block.text.startsWith("↳ ") || !ARROW_LINE.test(block.text)) return message;
			const text = block.text.replace(ARROW_LINE, "");
			// Changed text must not carry the provider signature of the original.
			const { textSignature: _signature, ...rest } = block;
			const content = text
				? message.content.with(index, { ...rest, text })
				: message.content.filter((_, i) => i !== index);
			if (content.length === 0) return message;
			changed = true;
			return { ...message, content };
		});
		return changed ? { messages } : undefined;
	});
}
