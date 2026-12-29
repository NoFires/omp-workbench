// Ported from better-pi-rewind 0.4.0 (MIT, Copyright (c) 2026 Raine) for omp 19.2:
// the pi-tui Component/select-list API became a plain rows view with omp key ids.
import { relative } from "node:path";
import { truncate } from "@oh-my-pi/pi-tui/text/width";
import { viewKeys, type ViewTheme } from "../ui.ts";
import { DiffCache, getCheckpointDiff, type CheckpointHistory, type DiffResult } from "./file-history.ts";
import { getGitResetPlan, type GitResetPlan } from "./git-history.ts";
import type { Checkpoint } from "./types.ts";

export interface RewindSelectorItem {
	checkpoint: Checkpoint;
	prompt: string;
	timestamp: string;
}

export interface RewindSelection extends RewindSelectorItem {
	diff: DiffResult;
	comparison: DiffCache;
	gitPlan: GitResetPlan;
}

interface PickerOptions {
	items: RewindSelectorItem[];
	history: CheckpointHistory;
	agentDir: string;
	cwd: string;
	theme: ViewTheme;
	rows: () => number;
	requestRender: () => void;
	done: (item: RewindSelection | undefined) => void;
}

/** Prompt picker. The last (synthetic) row is the current working tree. */
export class RewindSelector {
	private readonly options: PickerOptions;
	private readonly previews = new Map<number, string>();
	private readonly cache = new DiffCache();
	private selected: number;
	private choosing = false;
	private closed = false;
	private active?: { index: number; choosing: boolean; controller: AbortController };

	constructor(options: PickerOptions) {
		this.options = options;
		this.selected = options.items.length;
	}

	dispose(): void {
		this.closed = true;
		this.active?.controller.abort();
	}

	private finish(selection?: RewindSelection): void {
		this.dispose();
		this.options.done(selection);
	}

	private summary(diff: DiffResult, cwd: string): string {
		const { theme } = this.options;
		const count = diff.changedFiles.length;
		const errors = diff.errors.length ? theme.fg("warning", `${diff.errors.length} not compared`) : "";
		if (!count) return errors || "No code changes";
		const names = diff.changedFiles.slice(0, 2).map(file => relative(cwd, file) || file).join(", ");
		const changes = `${theme.fg("success", `+${diff.additions}`)} ${theme.fg("error", `-${diff.deletions}`)}`;
		return `${count} ${count === 1 ? "file" : "files"} ${changes}${errors ? `, ${errors}` : ""}: ${names}${count > 2 ? ` and ${count - 2} more` : ""}`;
	}

	// One job at a time. Recompute the next priority from the live viewport on each paint;
	// rapid scrolling cannot queue up off-screen work or select an old request.
	private schedule(index: number | undefined): void {
		if (this.closed) return;
		const choosing = this.choosing;
		if (this.active) {
			if (this.active.index !== index || this.active.choosing !== choosing) this.active.controller.abort();
			return;
		}
		if (index === undefined) return;
		const { items, history, agentDir, cwd, requestRender } = this.options;
		const item = items[index]!;
		const controller = new AbortController();
		const { signal } = controller;
		this.active = { index, choosing, controller };
		setImmediate(async () => {
			try {
				if (signal.aborted) return;
				const comparison = choosing ? new DiffCache() : this.cache;
				const [diff, gitPlan] = await Promise.all([
					getCheckpointDiff(history, item.checkpoint, agentDir, comparison, signal),
					choosing ? getGitResetPlan(item.checkpoint.git, cwd, signal) : undefined,
				]);
				if (signal.aborted) return;
				if (gitPlan) this.finish({ ...item, diff, comparison, gitPlan });
				else this.previews.set(index, this.summary(diff, item.checkpoint.cwd));
			} catch (error) {
				if (!signal.aborted) {
					this.choosing = false;
					this.previews.set(index, `Comparison failed: ${error instanceof Error ? error.message : String(error)}`);
				}
			} finally {
				this.active = undefined;
				if (!this.closed) requestRender();
			}
		});
	}

	render(width: number): string[] {
		const { items, theme, rows } = this.options;
		const total = items.length + 1;
		const visible = Math.max(1, Math.min(8, Math.floor((rows() - 7) / 3)));
		const start = Math.max(0, Math.min(this.selected - Math.floor(visible / 2), total - visible));
		const end = Math.min(total, start + visible);
		const lines = ["", theme.bold(theme.fg("accent", "Rewind")), "", "Restore code and/or conversation to before...", ""];
		let next = this.choosing ? this.selected : undefined;
		for (let index = start; index < end; index++) {
			const item = items[index];
			const selected = index === this.selected;
			const cursor = selected ? theme.fg("accent", "❯ ") : "  ";
			const label = item ? item.prompt.replace(/\s+/g, " ").trim() : "(current)";
			const text = truncate(label, Math.max(1, width - 2), "...");
			lines.push(cursor + (selected ? theme.bold(theme.fg("accent", text)) : text));
			if (item) {
				const stats = selected && this.choosing ? "Checking files and Git..." : this.previews.get(index);
				lines.push(`  ${theme.fg("muted", stats ?? "Calculating changes...")}`);
				if (!stats && (next === undefined || Math.abs(index - this.selected) < Math.abs(next - this.selected))) next = index;
			}
			lines.push("");
		}
		this.schedule(next);
		lines.push(theme.fg("dim", `  ${this.selected + 1}/${total}  ↑↓ navigate  enter select  esc/ctrl+c cancel`));
		return lines.map(line => truncate(line, Math.max(0, width), ""));
	}

	handleInput(data: string): void {
		const { items, requestRender } = this.options;
		for (const { id } of viewKeys(data)) {
			if (id === "up" || id === "down") {
				this.choosing = false;
				this.selected = (this.selected + (id === "up" ? items.length : 1)) % (items.length + 1);
			} else if (id === "enter") {
				if (this.selected === items.length) return this.finish();
				this.choosing = true;
			} else if (id === "escape" || id === "ctrl+c") {
				return this.finish();
			}
		}
		if (this.active && (this.active.choosing !== this.choosing || (this.choosing && this.active.index !== this.selected))) {
			this.active.controller.abort();
		}
		requestRender();
	}
}
