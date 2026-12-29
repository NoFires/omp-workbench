// Ported from better-pi-rewind 0.4.0 (MIT, Copyright (c) 2026 Raine) for omp 19.2. Changes: the
// two selectors are rows views (see those files), the Esc-Esc shortcut moved to input-router.ts,
// and only /checkpoint is registered (/rewind is omp's built-in /branch alias).
import {
	getAgentDir,
	isToolCallEventType,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type SessionEntry,
} from "@oh-my-pi/pi-coding-agent";
import { relative, resolve } from "node:path";
import {
	CheckpointHistory,
	DiffCache,
	captureFileVersion,
	captureTrackedFiles,
	createSnapshotRecord,
	getCheckpointDiff,
	makeTrackingPath,
	recordsFromEntries,
	restoreCheckpoint,
} from "./file-history.ts";
import {
	captureGitCheckpoint,
	getGitResetPlan,
	resetGitCommits,
	type GitResetPlan,
	type GitResetTarget,
} from "./git-history.ts";
import { rewindConversation } from "./host-adapter.ts";
import { RewindSelector, type RewindSelection, type RewindSelectorItem } from "./rewind-selector.ts";
import { restoreSummary } from "./restore-summary.ts";
import { RestoreSelector } from "./restore-selector.ts";
import { buildRestoreActions, gitResetActionLabel, type RestoreAction } from "./restore-actions.ts";
import { toolInputPaths } from "./tool-input-paths.ts";
import {
	REWIND_ENTRY_TYPE,
	REWIND_ENTRY_VERSION,
	type CheckpointUpdateRecord,
	type Checkpoint,
	type RestoreResult,
} from "./types.ts";

let selector: ((ctx: ExtensionCommandContext) => Promise<void>) | undefined;

/** Open the rewind picker (Esc Esc in input-router.ts, or /checkpoint). */
export function openRewind(ctx: ExtensionCommandContext): Promise<void> {
	return selector?.(ctx) ?? Promise.resolve();
}

interface RuntimeState {
	history: CheckpointHistory;
	storeId: string;
	currentCheckpointId?: string;
	pendingUserMessage: boolean;
}

function userPrompt(entry: SessionEntry): string | undefined {
	if (entry.type !== "message" || entry.message.role !== "user") return undefined;
	const content = entry.message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return undefined;
	const text = content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	return text || undefined;
}

function gitResetMessage(target: GitResetTarget): string {
	if (target.kind === "amended-commit") return "amended commit rolled back";
	const count = target.commitCount;
	return `${count} ${count === 1 ? "commit" : "commits"} reset`;
}

function notifyErrors(ctx: ExtensionContext, errors: Array<{ path: string; error: string }>, action: string): void {
	if (errors.length === 0) return;
	const first = errors[0];
	const detail = first ? `: ${first.path}: ${first.error}` : "";
	ctx.ui.notify(`${action} had ${errors.length} ${errors.length === 1 ? "error" : "errors"}${detail}`, "warning");
}

export function registerRewind(pi: ExtensionAPI): void {
	const agentDir = getAgentDir();
	let state: RuntimeState | undefined;
	let suppressBranchPromptFor: string | undefined;

	function rebuildState(ctx: ExtensionContext): RuntimeState {
		const history = new CheckpointHistory(recordsFromEntries(ctx.sessionManager.getBranch()));
		state = {
			history,
			storeId: ctx.sessionManager.getSessionId(),
			currentCheckpointId: history.latest()?.userEntryId,
			pendingUserMessage: false,
		};
		return state;
	}

	function getState(ctx: ExtensionContext): RuntimeState {
		if (!state || state.storeId !== ctx.sessionManager.getSessionId()) return rebuildState(ctx);
		return state;
	}

	// Both the branch gate and /checkpoint must stop before moving the conversation
	// if the user declines, Git fails, or even one checkpointed file cannot be restored.
	async function restoreCode(
		ctx: ExtensionContext,
		current: RuntimeState,
		checkpoint: Checkpoint,
		comparison: DiffCache,
		plan?: Extract<GitResetPlan, { kind: "available" }>,
	): Promise<RestoreResult | undefined> {
		try {
			if (plan) {
				const target = plan.target;
				const title = target.kind === "amended-commit"
					? "Roll back amended commit?"
					: `Hard-reset ${target.commitCount} ${target.commitCount === 1 ? "commit" : "commits"}?`;
				const confirmed = await ctx.ui.confirm(
					title,
					"This runs git reset --hard. Uncommitted working tree and index changes may be discarded. Checkpointed files are restored afterward.",
				);
				if (!confirmed) return;
			}
			if (current !== getState(ctx)) throw new Error("The active conversation branch changed");
			const reset = plan ? async () => {
				const target = await resetGitCommits(plan, ctx.cwd);
				ctx.ui.notify(gitResetMessage(target), "info");
			} : undefined;
			const result = await restoreCheckpoint(current.history, checkpoint, agentDir, comparison, reset);
			const summary = restoreSummary(result, ctx.cwd);
			if (result.cancel) {
				const first = result.errors[0]!;
				ctx.ui.notify(`Code restore incomplete; conversation not rewound. ${summary}. ${first.path}: ${first.error}`, "error");
				return;
			}
			ctx.ui.notify(summary, "info");
			return result;
		} catch (error) {
			ctx.ui.notify(`Restore failed; conversation not rewound: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		}
	}

	pi.on("session_start", (_event, ctx) => { rebuildState(ctx); });
	pi.on("session_switch", (_event, ctx) => { rebuildState(ctx); });
	pi.on("session_branch", (_event, ctx) => { rebuildState(ctx); });
	pi.on("session_tree", (_event, ctx) => { rebuildState(ctx); });
	pi.on("session_clear", (_event, ctx) => { rebuildState(ctx); });

	pi.on("message_end", async (event, ctx) => {
		if (event.message.role === "user") getState(ctx).pendingUserMessage = true;
	});

	pi.on("message_start", async (event, ctx) => {
		if (event.message.role !== "assistant") return;
		const current = getState(ctx);
		if (!current.pendingUserMessage) return;
		current.pendingUserMessage = false;

		const entry = ctx.sessionManager.getBranch().findLast(entry => entry.type === "message" && entry.message.role === "user");
		const prompt = entry ? userPrompt(entry) : undefined;
		if (!entry || !prompt) return;
		if (current.history.get(entry.id)) {
			current.currentCheckpointId = entry.id;
			return;
		}

		const [captured, git] = await Promise.all([
			captureTrackedFiles(current.history.getTrackedPaths(), ctx.cwd, agentDir, current.storeId, current.history.latest()?.files),
			captureGitCheckpoint(ctx.cwd),
		]);
		const record = createSnapshotRecord(entry.id, prompt, ctx.cwd, captured.files, git);
		pi.appendEntry(REWIND_ENTRY_TYPE, record);
		current.history.apply(record);
		current.currentCheckpointId = entry.id;
		notifyErrors(ctx, captured.errors, "Checkpoint capture");
	});

	pi.on("tool_call", async (event, ctx) => {
		if (!isToolCallEventType("edit", event) && !isToolCallEventType("write", event) && event.toolName !== "apply_patch") {
			return;
		}
		const current = getState(ctx);
		const checkpoint = current.currentCheckpointId
			? current.history.get(current.currentCheckpointId)
			: current.history.latest();
		if (!checkpoint) return;

		const files: CheckpointUpdateRecord["files"] = {};
		for (const inputPath of toolInputPaths(event.toolName, event.input)) {
			const absolutePath = resolve(ctx.cwd, inputPath);
			const trackingPath = makeTrackingPath(checkpoint.cwd, absolutePath);
			if (checkpoint.files[trackingPath]) continue;

			try {
				files[trackingPath] = await captureFileVersion(absolutePath, agentDir, current.storeId);
			} catch (error) {
				ctx.ui.notify(
					`Could not checkpoint ${absolutePath}: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
			}
		}
		if (Object.keys(files).length === 0) return;
		const record: CheckpointUpdateRecord = {
			version: REWIND_ENTRY_VERSION,
			kind: "update",
			userEntryId: checkpoint.userEntryId,
			files,
		};
		pi.appendEntry(REWIND_ENTRY_TYPE, record);
		current.history.apply(record);
	});

	pi.on("session_before_branch", async (event, ctx) => {
		// A fork or /btw keeps entryId; only a branch rewinds to before it.
		if (event.reason !== "branch" || suppressBranchPromptFor === event.entryId) return;
		const current = getState(ctx);
		const checkpoint = current.history.get(event.entryId);
		if (!checkpoint || !ctx.hasUI) return;

		const comparison = new DiffCache();
		const [diff, gitPlan] = await Promise.all([
			getCheckpointDiff(current.history, checkpoint, agentDir, comparison),
			getGitResetPlan(checkpoint.git, ctx.cwd),
		]);
		if (diff.errors.length) {
			notifyErrors(ctx, diff.errors, "Checkpoint comparison");
			const keep = "Branch conversation only (keep current code)";
			const choice = await ctx.ui.select("Cannot safely restore code", ["Cancel branch", keep]);
			if (choice !== keep) return { cancel: true };
			return;
		}
		const fileCount = diff.changedFiles.length;
		const resetTarget = gitPlan.kind === "available" ? gitPlan.target : undefined;
		if (fileCount === 0 && !resetTarget) return;

		const files = `${fileCount} changed ${fileCount === 1 ? "file" : "files"}`;
		const reset = resetTarget ? gitResetActionLabel(resetTarget) : undefined;
		const restoreFiles = `Restore ${files}`;
		const restoreAndReset = reset ? `Restore ${files} and ${reset}` : undefined;
		const resetOnly = resetTarget ? gitResetActionLabel(resetTarget, true) : undefined;
		const choices = fileCount > 0
			? [restoreFiles, ...(restoreAndReset ? [restoreAndReset] : []), "Keep current code", "Cancel branch"]
			: [resetOnly!, "Keep current code and Git history", "Cancel branch"];
		const choice = await ctx.ui.select("Restore code with conversation?", choices);
		if (!choice || choice === "Cancel branch" || !choices.includes(choice)) return { cancel: true };
		if (choice === "Keep current code" || choice === "Keep current code and Git history") return;

		const resetGit = choice === restoreAndReset || choice === resetOnly;
		const plan = resetGit && gitPlan.kind === "available" ? gitPlan : undefined;
		if (!(await restoreCode(ctx, current, checkpoint, comparison, plan))) return { cancel: true };
	});

	async function rewindCommand(_args: string, ctx: ExtensionCommandContext): Promise<void> {
		if (!ctx.hasUI || ctx.mode !== "tui") {
			ctx.ui.notify("/checkpoint requires an interactive terminal UI", "warning");
			return;
		}
		try {
			await ctx.waitForIdle();
			const current = getState(ctx);
			const branch = ctx.sessionManager.getBranch();
			const items: RewindSelectorItem[] = [];
			for (let i = branch.length - 1; i >= 0 && items.length < 100; i--) {
				const entry = branch[i]!;
				const checkpoint = current.history.get(entry.id);
				if (!checkpoint) continue;
				const prompt = userPrompt(entry);
				if (prompt) items.push({ checkpoint, prompt, timestamp: entry.timestamp });
			}
			if (!items.length) {
				ctx.ui.notify("No code checkpoints are available yet", "warning");
				return;
			}
			items.reverse();
			const selected = await ctx.ui.custom<RewindSelection | undefined>((ui, theme, _keybindings, done) =>
				new RewindSelector({
					items, history: current.history, agentDir, cwd: ctx.cwd, theme, done,
					rows: () => ui.size().rows,
					requestRender: () => ui.requestRender(),
				}),
			);
			if (!selected) return;

			const { checkpoint, comparison, diff, gitPlan } = selected;
			notifyErrors(ctx, diff.errors, "Checkpoint comparison");
			const resetTarget = gitPlan.kind === "available" ? gitPlan.target : undefined;
			const actions = buildRestoreActions(diff.changedFiles.length, resetTarget, diff.errors.length > 0);
			const action = await ctx.ui.custom<RestoreAction | undefined>((ui, theme, _keybindings, done) => {
				const menu = new RestoreSelector({
					prompt: selected.prompt,
					timestamp: selected.timestamp,
					fileCount: diff.changedFiles.length,
					files: diff.changedFiles.slice(0, 5).map((file) => relative(checkpoint.cwd, file) || file),
					additions: diff.additions,
					deletions: diff.deletions,
					comparisonErrors: diff.errors.length,
				}, actions, theme, done);
				return {
					render: (width: number) => menu.render(width),
					handleInput: (data: string) => {
						menu.handleInput(data);
						ui.requestRender();
					},
				};
			});
			if (!action || action.cancel) return;

			if (current !== getState(ctx)) throw new Error("The active conversation branch changed");
			const plan = action.resetGit && gitPlan.kind === "available" ? gitPlan : undefined;
			let restored: RestoreResult | undefined;
			if (action.restoreCode) {
				restored = await restoreCode(ctx, current, checkpoint, comparison, plan);
				if (!restored) return;
			}
			if (!action.restoreConversation) return;

			const effects = [
				...(plan ? [gitResetMessage(plan.target)] : []),
				...(restored ? [restoreSummary(restored, ctx.cwd)] : []),
			];
			const suffix = effects.length > 0 ? ` and ${effects.join(" and ")}` : "";
			suppressBranchPromptFor = checkpoint.userEntryId;
			try {
				const result = await rewindConversation(
					ctx, checkpoint.userEntryId, selected.prompt, `Conversation rewound${suffix}`, "info",
				);
				if (result.cancelled) ctx.ui.notify("Conversation rewind was cancelled", "warning");
			} finally {
				suppressBranchPromptFor = undefined;
			}
		} catch (error) {
			ctx.ui.notify(`Rewind failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	}

	// "/rewind" is omp's built-in /branch alias, so the extension command is reachable as /checkpoint.
	pi.registerCommand("checkpoint", {
		description: "Restore code and/or conversation to an earlier user prompt",
		handler: rewindCommand,
	});
	selector = rewindCommand;
}
