import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
	type ExtensionAPI,
	type ExtensionCommandContext,
	FileSessionStorage,
	type PickerListing,
	getAgentDir,
	SessionManager,
	type SessionInfo,
} from "@oh-my-pi/pi-coding-agent";
import { loadPinnedSessionIds, toggleSessionPin } from "@oh-my-pi/pi-coding-agent/session/session-pins";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { ensureInputRouter } from "./input-router";
import { viewKeys, type ViewKey, type ViewTheme } from "./ui";
import { cleanSummary, formatAge, sessionName, STATUS_STYLE, statusKind } from "./agents-format";
import {
	type ArchivedSessionMeta,
	archiveLimit,
	archiveSessionWithBackup,
	loadArchiveHistory,
	restoreSessionFromArchive,
} from "./archive-store";
import { type PreviewLine, readLatestAssistant, readPreview } from "./session-files";
import { resolveContinuations, visibleSessions } from "./session-lineage";
import {
	type Cursor, type Group, type GroupMode, type ListRow, type SessionLayout,
	loadCursor, preferredPath, saveCursor, sessionLayout,
} from "./session-list";
import { SessionReader } from "./session-reader";

const HOME = homedir();
const PANEL_MIN_HEIGHT = 14;

let archiveQueue: Promise<void> = Promise.resolve();
/** Cleanup handle for the active cross-directory `/move` hint and submit transform. */
let pendingMoveCleanup: (() => void) | undefined;

function enqueueArchiveOp<T>(task: () => Promise<T>): Promise<T> {
	const next = archiveQueue.then(task, task);
	archiveQueue = next.then(
		() => undefined,
		() => undefined,
	);
	return next;
}

type ViewResult =
	| { kind: "attach"; path: string; id: string; submitted: boolean }
	| { kind: "new"; cwd: string | undefined }
	| { kind: "archive-current"; session: SessionInfo };

/** Side effects the view asks of the session owner while it stays open. */
interface ViewHooks {
	/** Stop the run of `path`; `ok` is false when it cannot be stopped from here. */
	stop(path: string): Promise<HookResult>;
	archive(meta: ArchivedSessionMeta): Promise<HookResult>;
	restore(meta: ArchivedSessionMeta): Promise<HookResult>;
	rename(session: SessionInfo, title: string): Promise<string>;
	reload(): Promise<SessionInfo[]>;
}

/** Outcome of a Ctrl+X / undo side effect, with the line the view echoes back. */
interface HookResult {
	readonly ok: boolean;
	readonly note: string;
}

function buildSessionHaystack(session: SessionInfo): string {
	return [session.title ?? "", session.firstMessage, session.cwd, session.status ?? "", session.id]
		.join(" ")
		.toLowerCase();
}

function fit(text: string, width: number): string {
	if (width <= 0) return "";
	return truncate(text, width, "…");
}

function padTo(text: string, width: number): string {
	const w = Math.max(0, width);
	if (w === 0) return "";
	const fitted = truncate(text, w, "…");
	return fitted + " ".repeat(Math.max(0, w - visibleWidth(fitted)));
}

function rightAlign(text: string, width: number): string {
	const w = Math.max(0, width);
	if (w === 0) return "";
	const fitted = truncate(text, w, "…");
	return " ".repeat(Math.max(0, w - visibleWidth(fitted))) + fitted;
}

function shortCwd(cwd: string): string {
	if (!cwd) return "(unknown)";
	return cwd === HOME || cwd.startsWith(`${HOME}/`) ? `~${cwd.slice(HOME.length)}` : cwd;
}

function groupGlyph(group: Group, theme: ViewTheme): string {
	switch (group) {
		case "Pinned":
			return theme.fg("accent", "★");
		case "Working":
			return theme.fg(STATUS_STYLE.working.color, STATUS_STYLE.working.glyph);
		case "Stopped":
			return theme.fg(STATUS_STYLE.stopped.color, STATUS_STYLE.stopped.glyph);
		case "Completed":
			return theme.fg(STATUS_STYLE.done.color, STATUS_STYLE.done.glyph);
		case "Failed":
			return theme.fg(STATUS_STYLE.failed.color, STATUS_STYLE.failed.glyph);
		case "Idle":
			return theme.fg(STATUS_STYLE.idle.color, STATUS_STYLE.idle.glyph);
	}
}

/**
 * The fullscreen session list. A rows view: omp draws `render(width)` and hands
 * every key to `handleInput` as raw bytes.
 */
export class WorkbenchAgentsView {
	#sessions: SessionInfo[];
	#continuations: ReadonlyMap<string, string> = new Map();
	readonly #haystacks = new Map<string, string>();
	#projects = 0;
	#loading = true;
	#navigated = false;
	readonly #cursor?: Cursor;
	readonly #folded = new Set<string>();
	#filtering = false;
	#reader?: SessionReader;
	#rename?: string;
	#trash?: number;
	#help = false;
	readonly #pins: Set<string>;
	readonly #currentPath: string | undefined;
	readonly #hooks: ViewHooks;
	#busy: boolean;
	readonly #here: string;
	readonly #theme: ViewTheme;
	readonly #rows: () => number;
	readonly #requestRender: () => void;
	readonly #done: (result: ViewResult | undefined) => void;

	#query = "";
	#selectedPath: string | undefined;
	#peek = false;
	#groupMode: GroupMode = "directory";
	#finished = false;
	#acting = false;
	#notice: { text: string; tone: "muted" | "warning" | "error" } | undefined;
	readonly #stopped = new Set<string>();
	#undoStack: ArchivedSessionMeta[];
	readonly #archivedInView = new Set<string>();
	#layout?: SessionLayout;
	readonly #summaries = new Map<string, string>();
	readonly #summaryPending = new Set<string>();
	readonly #previews = new Map<string, PreviewLine[]>();
	#previewPath: string | undefined;
	#previewLines: PreviewLine[] | undefined;
	#previewError: string | undefined;
	#previewLoading = false;
	#previewToken = 0;

	constructor(
		sessions: SessionInfo[],
		cursor: Cursor | undefined,
		pins: Set<string>,
		currentPath: string | undefined,
		here: string,
		busy: boolean,
		hooks: ViewHooks,
		theme: ViewTheme,
		rows: () => number,
		requestRender: () => void,
		done: (result: ViewResult | undefined) => void,
		initialUndo: ArchivedSessionMeta[] = [],
	) {
		this.#sessions = sessions;
		this.#cursor = cursor;
		this.#projects = new Set(sessions.map(s => s.cwd)).size;
		this.#pins = pins;
		this.#currentPath = currentPath;
		this.#here = here;
		this.#hooks = hooks;
		this.#busy = busy;
		this.#theme = theme;
		this.#rows = rows;
		this.#requestRender = requestRender;
		this.#done = done;
		this.#undoStack = initialUndo;
		this.#selectedPath = preferredPath(sessions, cursor, currentPath);
	}

	/** Hydrate only after the first render. Never steal focus after the user starts navigating. */
	async populate(complete: Promise<SessionInfo[]>): Promise<void> {
		try {
			const sessions = await complete;
			if (!this.open) return;
			await this.#replaceSessions(sessions);
		} catch (error) {
			this.#warn(error);
		} finally {
			this.#loading = false;
			if (this.open) this.#requestRender();
		}
	}

	async #replaceSessions(sessions: SessionInfo[]): Promise<void> {
		const continuations = await resolveContinuations(sessions);
		if (!this.open) return;
		this.#sessions = sessions;
		this.#projects = new Set(sessions.map(s => s.cwd)).size;
		this.#continuations = continuations;
		this.#haystacks.clear();
		this.#layout = undefined;
		if (!this.#navigated) this.#selectedPath = preferredPath(sessions, this.#cursor, this.#currentPath);
		const path = this.#selectedPath;
		if (path && path !== this.#currentPath) this.#selectedPath = continuations.get(path) ?? path;
		this.#ensureSelection();
		this.#loadPreviewIfOpen();
	}

	get cursor(): Cursor | undefined {
		const selected = this.#selectedRow();
		return selected && { id: selected.id, cwd: selected.cwd };
	}

	/** False once the view finished; its keys and the router's interceptor ignore it then. */
	get open(): boolean {
		return !this.#finished;
	}

	/** Number of non-open sessions archived while this view instance was open. */
	get archivedCount(): number {
		return this.#archivedInView.size;
	}

	/** Close with `result`; later keys are ignored. */
	finish(result: ViewResult | undefined): void {
		if (this.#finished) return;
		this.#finished = true;
		this.#previewToken++;
		this.#reader?.dispose();
		this.#done(result);
	}

	#filtered(): SessionInfo[] {
		const visible = visibleSessions(this.#sessions, this.#continuations, this.#currentPath);
		const query = this.#query.trim().toLowerCase();
		if (!query) return visible;
		const tokens = query.split(/\s+/);
		return visible.filter(session => {
			let haystack = this.#haystacks.get(session.path);
			if (haystack === undefined) {
				haystack = buildSessionHaystack(session);
				this.#haystacks.set(session.path, haystack);
			}
			return tokens.every(token => haystack.includes(token));
		});
	}

	/** Newest file of the selected conversation; a superseded copy is followed to it. */
	#latestOf(session: SessionInfo): SessionInfo {
		const head = this.#continuations.get(session.path);
		if (!head) return session;
		return this.#sessions.find(item => item.path === head) ?? session;
	}

	#listRows() {
		return this.#layout ??= sessionLayout(
			this.#filtered(), this.#pins, this.#groupMode, this.#here,
			this.#busy ? this.#currentPath : undefined, this.#query ? new Set() : this.#folded,
		);
	}

	#position() {
		return this.#selectedPath ? this.#listRows().positions.get(this.#selectedPath) : undefined;
	}

	#selectedRow(): SessionInfo | undefined {
		return this.#listRows().order[this.#position()?.index ?? 0];
	}

	#selectedSession(): SessionInfo | undefined {
		return this.#position()?.folded ? undefined : this.#selectedRow();
	}

	#ensureSelection(): void {
		if (!this.#position()) this.#selectedPath = this.#listRows().order[0]?.path;
	}

	#move(delta: number): void {
		const { order } = this.#listRows();
		if (!order.length) return;
		const next = Math.min(order.length - 1, Math.max(0, (this.#position()?.index ?? 0) + delta));
		this.#navigated = true;
		this.#selectedPath = order[next].path;
		this.#loadPreviewIfOpen();
		this.#requestRender();
	}

	#toggleGroup(): void {
		const position = this.#position();
		if (!position || this.#query) return;
		this.#navigated = true;
		if (position.folded) this.#folded.delete(position.key);
		else this.#folded.add(position.key);
		this.#layout = undefined;
		const { order, positions } = this.#listRows();
		this.#selectedPath = order.find(s => positions.get(s.path)?.key === position.key)?.path;
		this.#loadPreviewIfOpen();
		this.#requestRender();
	}

	#loadPreviewIfOpen(): void {
		if (!this.#peek) return;
		const selected = this.#selectedSession();
		if (selected && this.#previewPath === selected.path) return;
		// Invalidate before the cache hit as well: A → slow B → cached A.
		const token = ++this.#previewToken;
		this.#previewPath = selected?.path;
		this.#previewLines = undefined;
		this.#previewError = undefined;
		this.#previewLoading = false;
		if (!selected) return;
		const cached = this.#previews.get(selected.path);
		if (cached) {
			this.#previewLines = cached;
			return;
		}
		this.#previewLoading = true;
		this.#requestRender();
		void readPreview(selected.path).then(
			lines => {
				if (token !== this.#previewToken) return;
				if (this.#previews.size >= 64) this.#previews.delete(this.#previews.keys().next().value!);
				this.#previews.set(selected.path, lines);
				this.#previewLines = lines;
				this.#previewError = undefined;
				this.#previewLoading = false;
				this.#requestRender();
			},
			() => {
				if (token !== this.#previewToken) return;
				this.#previewLines = undefined;
				this.#previewError = "(could not read session file)";
				this.#previewLoading = false;
				this.#requestRender();
			},
		);
	}

	#warn(error: unknown): void {
		this.#notice = { text: error instanceof Error ? error.message : String(error), tone: "warning" };
		if (this.open) this.#requestRender();
	}

	async #act(run: () => Promise<void>): Promise<void> {
		if (this.#acting) return;
		this.#acting = true;
		this.#navigated = true;
		try {
			await run();
		} catch (error) {
			this.#warn(error);
		} finally {
			this.#acting = false;
			if (this.open) this.#requestRender();
		}
	}

	async #refreshArchive(): Promise<void> {
		await archiveQueue;
		this.#undoStack = await loadArchiveHistory(archiveDir());
		if (this.#trash !== undefined) this.#trash = Math.max(0, Math.min(this.#trash, this.#undoStack.length - 1));
	}

	async #changeArchive(meta: ArchivedSessionMeta, restore: boolean): Promise<void> {
		this.#notice = { text: restore ? "Restoring…" : "Backing up…", tone: "muted" };
		this.#requestRender();
		const outcome = await (restore ? this.#hooks.restore(meta) : this.#hooks.archive(meta));
		this.#notice = { text: outcome.note, tone: outcome.ok ? "muted" : "warning" };
		if (outcome.ok) {
			if (restore) {
				this.#archivedInView.delete(meta.id);
				this.#trash = undefined;
				this.#query = "";
				this.#filtering = false;
				this.#folded.clear();
				this.#selectedPath = meta.path;
			} else {
				this.#archivedInView.add(meta.id);
				const { order } = this.#listRows();
				const index = this.#position()?.index ?? 0;
				this.#selectedPath = (order[index + 1] ?? order[index - 1])?.path;
				this.#notice.text += " · u to undo";
			}
		}
		// Even a failed host drop can already have removed the transcript.
		// Reconcile both actual stores rather than assuming rollback or reusing stale metadata.
		this.#previews.delete(meta.path);
		this.#summaries.delete(meta.path);
		this.#previewPath = undefined;
		await Promise.all([this.#refreshArchive(), this.#hooks.reload().then(rows => this.#replaceSessions(rows))]);
	}

	async #stopOrArchive(): Promise<void> {
		const selected = this.#selectedSession();
		if (!selected) return;
		if (selected.path !== this.#currentPath) {
			await this.#changeArchive(toArchivedMeta(selected), false);
			return;
		}
		if (this.#busy && !this.#stopped.has(selected.path)) {
			const result = await this.#hooks.stop(selected.path);
			if (result.ok) {
				this.#busy = false;
				selected.status = "interrupted";
				this.#stopped.add(selected.path);
				this.#haystacks.delete(selected.path);
				this.#layout = undefined;
			}
			this.#notice = { text: result.note, tone: result.ok ? "muted" : "warning" };
			if (!result.note.startsWith("Session is idle")) return;
		}
		this.finish({ kind: "archive-current", session: selected });
	}

	async #restore(index = 0): Promise<void> {
		const meta = this.#undoStack.at(-1 - index);
		if (!meta) {
			this.#notice = { text: "Nothing to restore", tone: "muted" };
			return;
		}
		await this.#changeArchive(meta, true);
	}

	async #togglePin(): Promise<void> {
		const selected = this.#selectedSession();
		if (!selected) return;
		const pinned = await toggleSessionPin(selected.id);
		if (pinned) this.#pins.add(selected.id);
		else this.#pins.delete(selected.id);
		if (pinned) this.#folded.delete("Pinned");
		else if (this.#groupMode === "directory") this.#folded.delete(`dir:${selected.cwd || "(unknown)"}`);
		else this.#folded.clear();
		this.#layout = undefined;
		this.#notice = { text: pinned ? "Pinned" : "Unpinned", tone: "muted" };
	}

	#editTitle({ id, text }: ViewKey): void {
		const selected = this.#selectedSession();
		if (id === "escape" || id === "ctrl+c" || !selected) this.#rename = undefined;
		else if (id === "enter") {
			const title = this.#rename?.trim();
			if (!title) return;
			void this.#act(async () => {
				selected.title = await this.#hooks.rename(selected, title);
				this.#haystacks.delete(selected.path);
				this.#rename = undefined;
				this.#query = "";
				this.#filtering = false;
				this.#layout = undefined;
				this.#notice = { text: `Renamed to ${selected.title}`, tone: "muted" };
			});
		} else if (id === "backspace") this.#rename = Array.from(this.#rename ?? "").slice(0, -1).join("");
		else if (id === "ctrl+u") this.#rename = "";
		else if (id === "space" || text) this.#rename += id === "space" ? " " : text.replace(/[\p{Cc}]/gu, " ");
		this.#requestRender();
	}

	#openReader(initial?: SessionInfo): void {
		this.#reader = new SessionReader(this.#sessions, initial, this.#theme, this.#requestRender, () => {
			this.#reader?.dispose();
			this.#reader = undefined;
			this.#requestRender();
		});
		this.#requestRender();
	}

	#togglePeek(): void {
		this.#peek = !this.#peek;
		if (this.#peek) this.#loadPreviewIfOpen();
		this.#requestRender();
	}

	/** Cached summary; the first request for a session starts its tail read. */
	#summaryFor(session: SessionInfo): string {
		const cached = this.#summaries.get(session.path);
		if (cached !== undefined) return cached;
		if (session.lastReply) {
			const summary = cleanSummary(session.lastReply);
			this.#summaries.set(session.path, summary);
			return summary;
		}
		const fallback = cleanSummary(session.firstMessage) || session.firstMessage;
		if (!this.#summaryPending.has(session.path)) {
			this.#summaryPending.add(session.path);
			const settle = (summary: string): void => {
				this.#summaryPending.delete(session.path);
				if (!this.open) return;
				this.#summaries.set(session.path, summary);
				this.#requestRender();
			};
			void readLatestAssistant(session.path).then(
				text => settle((text && cleanSummary(text)) || fallback),
				() => settle(fallback),
			);
		}
		return fallback;
	}

	#renderHeader(width: number): string[] {
		const theme = this.#theme;
		const total = this.#sessions.length;
		const projects = this.#projects;
		const sessionWord = total === 1 ? "session" : "sessions";
		const projectWord = projects === 1 ? "project" : "projects";
		const left =
			theme.bold(theme.fg("accent", " Sessions")) +
			theme.fg("dim", ` · ${total} ${sessionWord} · ${projects} ${projectWord} · by ${this.#groupMode}${this.#loading ? " · scanning…" : ""}`);
		const count = this.#listRows().order.length;
		const pos = count > 0 ? `${(this.#position()?.index ?? 0) + 1}/${count}` : "0/0";
		const right = theme.fg("dim", `${pos} `);
		const rightW = visibleWidth(right);
		const leftFit = fit(left, Math.max(0, width - rightW - 1));
		const gap = Math.max(1, width - visibleWidth(leftFit) - rightW);
		const bar = fit(`${leftFit}${" ".repeat(gap)}${right}`, width);
		const sep = theme.fg("borderMuted", "─".repeat(width));
		return [bar, sep];
	}

	#renderGroupHeader(row: Extract<ListRow, { kind: "header" }>, width: number): string {
		const theme = this.#theme;
		const selected = row.folded && row.first === this.#selectedPath;
		const prefix = `${selected ? "❯ " : ""}${row.folded ? "▸" : "▾"} ${row.group ? `${groupGlyph(row.group, theme)} ` : ""}`;
		const countTag = theme.fg("dim", ` ${row.count} `);
		const labelBudget = Math.max(4, width - visibleWidth(prefix) - visibleWidth(countTag) - 2);
		const labelText = fit(row.group ? row.label : shortCwd(row.label), labelBudget);
		const head = `${prefix}${theme.bold(theme.fg("accent", labelText))}${countTag}`;
		const ruleLen = Math.max(0, width - visibleWidth(head));
		const line = fit(`${head}${theme.fg("borderMuted", "─".repeat(ruleLen))}`, width);
		return selected ? theme.bg("selectedBg", line) : line;
	}

	#renderSessionLine(row: Extract<ListRow, { kind: "session" }>, width: number): string {
		const theme = this.#theme;
		const { session, pinned } = row;
		const selected = session.path === this.#selectedPath;
		const current = session.path === this.#currentPath;
		const baseKind = statusKind(session.status);
		const effectiveKind = current && this.#busy && !this.#stopped.has(session.path) ? "working" : baseKind;
		const style = STATUS_STYLE[effectiveKind];

		const cursor = selected ? theme.fg("accent", "❯ ") : "  ";
		const glyph = `${theme.fg(style.color, style.glyph)} `;
		const glyphW = visibleWidth(style.glyph) + 1;

		const nameW = Math.min(44, Math.max(16, Math.floor(width * 0.3)));
		const statusW = 7;
		const ageW = 4;

		const rawName = sessionName(session.title, session.firstMessage, session.id);
		const pinPrefix = pinned ? theme.fg("accent", "★ ") : "";
		const pinW = pinned ? visibleWidth("★ ") : 0;
		const nameText = fit(rawName, Math.max(0, nameW - pinW));
		const namePad = " ".repeat(Math.max(0, nameW - pinW - visibleWidth(nameText)));
		const styledName = selected ? theme.bold(theme.fg("accent", nameText)) : theme.bold(theme.fg("text", nameText));
		const nameCol = `${pinPrefix}${styledName}${namePad}`;

		const statusCol =
			current && effectiveKind !== "stopped" && effectiveKind !== "working"
				? theme.bold(theme.fg("success", padTo("Current", statusW)))
				: theme.fg(style.color, padTo(style.label, statusW));

		const ageCol = theme.fg("dim", rightAlign(formatAge(session.modified), ageW));
		const summaryW = width - 2 - glyphW - nameW - 2 - statusW - 2 - 1 - ageW;

		let line: string;
		if (summaryW >= 8) {
			const summaryText = fit(this.#summaryFor(session), summaryW);
			const summaryPad = " ".repeat(Math.max(0, summaryW - visibleWidth(summaryText)));
			const summaryCol = `${theme.fg("muted", summaryText)}${summaryPad}`;
			line = `${cursor}${glyph}${nameCol}  ${statusCol}  ${summaryCol} ${ageCol}`;
		} else {
			const left = `${cursor}${glyph}${nameCol}  ${statusCol}`;
			const gap = Math.max(1, width - visibleWidth(left) - ageW);
			line = fit(`${left}${" ".repeat(gap)}${ageCol}`, width);
		}

		if (selected) {
			const fitted = fit(line, width);
			return theme.bg("selectedBg", `${fitted}${" ".repeat(Math.max(0, width - visibleWidth(fitted)))}`);
		}
		return fit(line, width);
	}

	#renderPeek(width: number, height: number): string[] {
		const theme = this.#theme;
		const selected = this.#selectedSession();
		const name = selected ? sessionName(selected.title, selected.firstMessage, selected.id) : "";
		const maxNameW = Math.max(8, width - 18);
		const lead = selected
			? `${theme.fg("borderAccent", "── ")}${theme.bold("Peek")}${theme.fg("dim", " · ")}${theme.bold(fit(name, maxNameW))} `
			: `${theme.fg("borderAccent", "── ")}${theme.bold("Peek")} `;
		const fillLen = Math.max(0, width - visibleWidth(lead));
		const borderLine = fit(`${lead}${theme.fg("borderAccent", "─".repeat(fillLen))}`, width);
		const meta = selected
			? (() => {
					const style = STATUS_STYLE[statusKind(selected.status)];
					return theme.fg("dim", `${style.glyph} ${style.label} · ${shortCwd(selected.cwd)} · ${formatAge(selected.modified)}`);
				})()
			: "";
		const lines: string[] = [borderLine, fit(meta, width), ""];
		const body: string[] = [];
		if (this.#previewLoading) {
			body.push(theme.fg("dim", "  Loading…"));
		} else if (this.#previewError) {
			body.push(theme.fg("dim", `  ${this.#previewError}`));
		} else if (this.#previewLines?.length) {
			const textBudget = Math.max(0, width - 4);
			for (const item of this.#previewLines) {
				const prefix = item.role === "user" ? theme.fg("accent", "❯") : theme.fg("muted", "●");
				const content = fit(item.text, textBudget);
				const styled = item.role === "user" ? theme.fg("text", content) : theme.fg("muted", content);
				body.push(fit(`  ${prefix} ${styled}`, width));
			}
		} else {
			body.push(theme.fg("dim", "  No messages yet."));
		}
		const budget = Math.max(1, height - lines.length - 1);
		for (const line of body.slice(-budget)) lines.push(line);
		while (lines.length < height) lines.push("");
		return lines.slice(0, height);
	}

	#renderFooter(width: number): string[] {
		const theme = this.#theme;
		const lines: string[] = [];
		if (this.#notice) {
			lines.push(fit(theme.fg(this.#notice.tone, this.#notice.text), width));
		}
		lines.push(theme.fg("borderMuted", "─".repeat(width)));

		const matchCount = this.#listRows().order.length;
		if (this.#rename !== undefined) {
			lines.push(fit(theme.fg("accent", `Rename › ${this.#rename}▏`), width));
			lines.push(fit(theme.fg("dim", "Enter save · Ctrl+U clear · Esc cancel"), width));
			return lines;
		}
		let right = "";
		if (this.#filtering) {
			right = theme.fg("dim", `${matchCount} ${matchCount === 1 ? "match" : "matches"} `);
		} else if (this.#undoStack.length > 0) {
			const top = this.#undoStack.at(-1)!;
			const name = sessionName(top.title, top.firstMessage, top.id);
			right = theme.fg("warning", fit(`[u] Undo “${name}” `, Math.min(36, Math.floor(width / 2))));
		}
		const rightW = visibleWidth(right);
		const promptLeft = this.#filtering
			? theme.fg("accent", `❯ ${fit(this.#query, width - rightW - 5)}▏`)
			: fit(theme.fg("dim", "Type to filter…   / full text   h history   r trash   p pin   F2 rename   Tab fold"), width - rightW - 1);
		const promptGap = rightW > 0 ? Math.max(1, width - visibleWidth(promptLeft) - rightW) : 0;
		lines.push(rightW > 0 ? fit(`${promptLeft}${" ".repeat(promptGap)}${right}`, width) : fit(promptLeft, width));

		const selected = this.#selectedSession();
		const isRunningOpen = Boolean(
			selected && selected.path === this.#currentPath && this.#busy && !this.#stopped.has(selected.path),
		);
		const hints: Array<[string, string]> = [
			["?", "keys"],
			["↑↓", "move"],
			["⏎", "attach"],
			["␣", this.#peek ? "close peek" : "peek"],
			["n", "new"],
			["^X", isRunningOpen ? "stop" : "archive"],
			...(this.#undoStack.length > 0
				? ([["u", this.#undoStack.length > 1 ? `undo (${this.#undoStack.length})` : "undo"]] as Array<[string, string]>)
				: []),
			["t", this.#groupMode === "directory" ? "by state" : "by directory"],
			["esc", "close"],
		];
		const sep = theme.fg("dim", "  ·  ");
		const sepW = 5;
		let hintLine = "";
		let usedW = 0;
		for (const [key, desc] of hints) {
			const piece = `${theme.fg("accent", key)} ${theme.fg("dim", desc)}`;
			const pieceW = visibleWidth(piece);
			const needed = usedW === 0 ? pieceW : sepW + pieceW;
			if (usedW + needed > width) break;
			hintLine += (usedW === 0 ? "" : sep) + piece;
			usedW += needed;
		}
		lines.push(hintLine);
		return lines;
	}

	#renderTrash(width: number, height: number): string[] {
		const theme = this.#theme;
		const lines = [theme.bold(theme.fg("accent", fit(` Trash · ${this.#undoStack.length} archived · retain ${archiveLimit()}`, width)))];
		const budget = height - (this.#notice ? 4 : 3);
		const at = this.#trash ?? 0;
		const start = Math.max(0, Math.min(at - Math.floor(budget / 2), this.#undoStack.length - budget));
		for (let i = start; i < Math.min(start + budget, this.#undoStack.length); i++) {
			const meta = this.#undoStack.at(-1 - i)!;
			const title = sessionName(meta.title, meta.firstMessage, meta.id);
			const line = fit(`${i === at ? "❯" : " "} ${formatAge(new Date(meta.archivedAt))}  ${title}  ·  ${shortCwd(meta.cwd)}`, width);
			lines.push(i === at ? theme.bg("selectedBg", line) : line);
		}
		if (!this.#undoStack.length) lines.push(theme.fg("dim", fit("  Trash is empty", width)));
		while (lines.length < budget + 1) lines.push("");
		if (this.#notice) lines.push(theme.fg(this.#notice.tone, fit(this.#notice.text, width)));
		lines.push(theme.fg("borderMuted", "─".repeat(width)), theme.fg("dim", fit("↑↓ move · Enter restore selected · Esc back", width)));
		return lines;
	}

	#renderHelp(width: number): string[] {
		const keys = [
			"↑↓ / PgUp PgDn   Move through sessions",
			"Enter / →        Attach or expand a folded group",
			"Space            Preview latest messages",
			"h                Read full history",
			"/                Search all transcripts",
			"Ctrl+F           Filter by title, first prompt, project, status or ID",
			"n                New session in highlighted workspace",
			"p / F2           Toggle pin / rename",
			"Tab / t          Fold group / switch directory and state grouping",
			"Ctrl+X           Stop current run; press again to archive",
			"r / u / Ctrl+R   Trash / undo latest archive",
			"Esc              Back",
		];
		return [this.#theme.bold(this.#theme.fg("accent", " Session keys")), "", ...keys.map(text => fit(text, width))];
	}

	render(width: number): string[] {
		const safeWidth = Math.max(1, width);
		const height = Math.max(PANEL_MIN_HEIGHT, this.#rows());
		if (this.#reader) return this.#reader.render(safeWidth, height);
		if (this.#trash !== undefined) return this.#renderTrash(safeWidth, height);
		if (this.#help) return this.#renderHelp(safeWidth);
		const { rows: layout } = this.#listRows();
		this.#ensureSelection();
		const header = this.#renderHeader(safeWidth);
		const footer = this.#renderFooter(safeWidth);
		const peekCap = Math.max(0, height - header.length - footer.length - 3);
		const peekHeight = this.#peek ? Math.min(16, Math.max(7, Math.floor(height / 3)), peekCap) : 0;
		const listHeight = Math.max(1, height - header.length - footer.length - peekHeight);

		const selectedLine = this.#position()?.line ?? 0;
		const lines: string[] = [...header];
		if (layout.length === 0) {
			if (this.#sessions.length === 0) {
				lines.push(fit(this.#theme.fg("dim", "  No sessions yet · press n to start one"), safeWidth));
			} else {
				lines.push(fit(this.#theme.fg("dim", `  No sessions match "${this.#query.trim()}"`), safeWidth));
				lines.push(fit(this.#theme.fg("dim", "  Esc clears the filter"), safeWidth));
			}
		} else {
			const maxStart = Math.max(0, layout.length - listHeight);
			const start = Math.min(maxStart, Math.max(0, (selectedLine < 0 ? 0 : selectedLine) - Math.floor(listHeight / 2)));
			for (const row of layout.slice(start, start + listHeight)) {
				if (!row) lines.push("");
				else if (row.kind === "header") lines.push(this.#renderGroupHeader(row, safeWidth));
				else lines.push(this.#renderSessionLine(row, safeWidth));
			}
		}
		while (lines.length < header.length + listHeight) lines.push(" ".repeat(safeWidth));
		if (this.#peek) lines.push(...this.#renderPeek(safeWidth, peekHeight));
		lines.push(...footer);
		while (lines.length < height) lines.push(" ".repeat(safeWidth));
		return lines.slice(0, height);
	}

	#setQuery(query: string, filtering = true): void {
		this.#navigated = true;
		this.#filtering = filtering;
		this.#query = query;
		this.#layout = undefined;
		this.#ensureSelection();
		this.#loadPreviewIfOpen();
		this.#requestRender();
	}

	/**
	 * `/resume <id>` when Enter would attach a session recorded in another
	 * directory, and closes the view. The extension `switchSession` passes omp no
	 * cwd-change callback, so only the built-in command can move the project
	 * there; the caller submits it with the same Enter.
	 */
	takeEnter(): string | undefined {
		if (this.#acting || this.#loading || this.#reader || this.#help || this.#trash !== undefined || this.#rename !== undefined) return;
		const picked = this.#selectedSession();
		if (!picked) return undefined;
		const selected = this.#latestOf(picked);
		if (!selected.cwd || resolve(selected.cwd) === resolve(this.#here)) return undefined;
		this.finish({ kind: "attach", path: selected.path, id: selected.id, submitted: true });
		return `/resume ${selected.id}`;
	}

	handleInput(data: string): void {
		for (const key of viewKeys(data)) {
			if (!this.open) return;
			this.#handle(key);
		}
	}

	#handle(key: ViewKey): void {
		const { id, text } = key;
		if (this.#acting || id === "f20") return;
		if (this.#reader) return this.#reader.handle(key);
		this.#notice = undefined;
		if (this.#rename !== undefined) return this.#editTitle(key);
		const page = Math.max(2, Math.floor(this.#rows() / 5));
		if (this.#help) {
			this.#help = false;
			this.#requestRender();
			return;
		}
		if (this.#trash !== undefined) {
			if (id === "escape" || id === "ctrl+c" || id === "r") this.#trash = undefined;
			else if (id === "enter") void this.#act(() => this.#restore(this.#trash));
			else {
				const delta = id === "up" ? -1 : id === "down" ? 1 : id === "pageUp" ? -page : id === "pageDown" ? page : 0;
				this.#trash = Math.max(0, Math.min(this.#undoStack.length - 1, this.#trash + delta));
			}
			this.#requestRender();
			return;
		}
		if (id === "ctrl+f") return this.#setQuery("");
		if (!this.#filtering && (text === "?" || id === "?")) {
			this.#help = true;
			this.#requestRender();
			return;
		}
		if (this.#loading && (["ctrl+x", "ctrl+r", "enter", "right", "f2"].includes(id) ||
			(!this.#filtering && (["u", "p", "r", "h", "/"].includes(id) || text === "/")))) {
			this.#warn("Still scanning sessions. Retry when the scan completes.");
			return;
		}
		if (!this.#filtering && (id === "/" || text === "/")) return this.#openReader();
		if (!this.#filtering && id === "h") {
			const selected = this.#selectedSession();
			if (selected) this.#openReader(selected);
			return;
		}
		if (!this.#filtering && id === "p") {
			void this.#act(() => this.#togglePin());
			return;
		}
		if (!this.#filtering && id === "r") {
			this.#trash = 0;
			void this.#act(() => this.#refreshArchive());
			return;
		}
		switch (id) {
			case "tab":
				this.#toggleGroup();
				return;
			case "f2":
				if (this.#selectedSession()) this.#rename = "";
				this.#requestRender();
				return;
			case "ctrl+c":
				this.finish(undefined);
				return;
			case "ctrl+x":
				void this.#act(() => this.#stopOrArchive());
				return;
			case "ctrl+r":
				void this.#act(() => this.#restore());
				return;
			case "escape":
				if (this.#peek) {
					this.#peek = false;
					this.#requestRender();
				} else if (this.#filtering) {
					this.#setQuery("", false);
				} else {
					this.finish(undefined);
				}
				return;
			case "up":
				this.#move(-1);
				return;
			case "down":
				this.#move(1);
				return;
			case "pageUp":
				this.#move(-page);
				return;
			case "pageDown":
				this.#move(page);
				return;
			case "home":
				this.#move(-this.#sessions.length);
				return;
			case "end":
				this.#move(this.#sessions.length);
				return;
			case "enter":
			case "right": {
				if (this.#position()?.folded) return this.#toggleGroup();
				const picked = this.#selectedSession();
				if (picked) {
					const selected = this.#latestOf(picked);
					this.finish({ kind: "attach", path: selected.path, id: selected.id, submitted: false });
				}
				return;
			}
			case "space":
				if (this.#filtering) this.#setQuery(`${this.#query} `);
				else this.#togglePeek();
				return;
			case "backspace":
				if (this.#filtering) {
					const query = Array.from(this.#query).slice(0, -1).join("");
					this.#setQuery(query, query.length > 0);
				}
				return;
			case "left":
				if (this.#peek) {
					this.#peek = false;
					this.#requestRender();
				}
				return;
			case "paste":
				if (text.trim()) this.#setQuery(`${this.#query}${text.replace(/\s+/g, " ").trim()}`);
				return;
			default:
				if (!this.#filtering && id === "n") {
					this.finish({ kind: "new", cwd: this.#selectedRow()?.cwd || undefined });
				} else if (!this.#filtering && id === "t") {
					this.#groupMode = this.#groupMode === "directory" ? "state" : "directory";
					this.#layout = undefined;
					this.#ensureSelection();
					this.#loadPreviewIfOpen();
					this.#requestRender();
				} else if (!this.#filtering && id === "u") {
					void this.#act(() => this.#restore());
				} else if (text) {
					this.#setQuery(this.#query + text);
				}
		}
	}
}

/** The open view; the router's input interceptor reads it for Enter. */
let active: WorkbenchAgentsView | undefined;

/**
 * Called first for every key while the view is open. Enter or → on a session
 * from another directory closes the view and names the command to submit.
 */
export function agentsViewEnter(data: string): string | undefined {
	const view = active;
	if (!view?.open) return undefined;
	const keys = viewKeys(data);
	if (keys.length !== 1 || (keys[0].id !== "enter" && keys[0].id !== "right")) return undefined;
	return view.takeEnter();
}

function archiveDir(): string {
	return join(getAgentDir(), "archived-sessions");
}

function getDropSession(ctx: ExtensionCommandContext): ((file: string) => Promise<void>) | undefined {
	// `SessionManager.dropSession` exists at runtime; extensions are handed the readonly Pick.
	const manager = ctx.sessionManager;
	const candidate = "dropSession" in manager ? manager.dropSession : undefined;
	return typeof candidate === "function" ? (candidate.bind(manager) as (file: string) => Promise<void>) : undefined;
}

function toArchivedMeta(session: SessionInfo): ArchivedSessionMeta {
	return {
		id: session.id,
		path: session.path,
		cwd: session.cwd,
		title: session.title,
		firstMessage: session.firstMessage,
		status: session.status,
		modifiedMs: session.modified.getTime(),
		archivedAt: Date.now(),
	};
}

function archiveSessionFile(ctx: ExtensionCommandContext, meta: ArchivedSessionMeta): Promise<HookResult> {
	return enqueueArchiveOp(async () => {
		if (meta.path === ctx.sessionManager.getSessionFile()) {
			return { ok: false, note: "Switch to another session before archiving this one" };
		}
		const drop = getDropSession(ctx);
		if (!drop) return { ok: false, note: "This omp build cannot delete sessions from an extension" };
		const release = new FileSessionStorage().claimSession(meta.id, meta.path);
		if (!release) return { ok: false, note: "Session changed or is open in another omp process" };
		try {
			await archiveSessionWithBackup(archiveDir(), meta, () => drop(meta.path));
			return { ok: true, note: `Archived "${sessionName(meta.title, meta.firstMessage, meta.id)}"` };
		} catch (error) {
			return { ok: false, note: `Archive failed: ${error instanceof Error ? error.message : String(error)}` };
		} finally {
			release();
		}
	});
}

function restoreArchivedMeta(meta: ArchivedSessionMeta): Promise<HookResult> {
	return enqueueArchiveOp(async () => {
		const label = sessionName(meta.title, meta.firstMessage, meta.id);
		const release = new FileSessionStorage().claimSession(meta.id, meta.path);
		if (!release) return { ok: false, note: "Restore refused: destination changed or in use" };
		try {
			const result = await restoreSessionFromArchive(archiveDir(), meta);
			if (!result.ok) {
				return { ok: false, note: result.error ?? `Could not restore "${label}"` };
			}
			return { ok: true, note: `Restored "${label}"` };
		} catch (error) {
			return { ok: false, note: `Restore failed: ${error instanceof Error ? error.message : String(error)}` };
		} finally {
			release();
		}
	});
}

/**
 * Agents view: every omp session in one fullscreen list. Opened by
 * `/sessions-view`, which the router submits on ← / Alt+A with an empty
 * composer (input-router.ts).
 *
 * Groups by directory, or by state after `t`; pins are omp's own (`/pin`).
 * Enter/→ attaches, Space peeks at the latest messages, `n` starts a new
 * session in the highlighted row's directory, Ctrl+X stops a running open
 * session or immediately archives any session (archiving the open session starts
 * a new session first), `u` / Ctrl+R (or `/undo-archive` after closing) restores
 * the most recently archived session, typing filters, Esc closes.
 *
 * Sessions from other directories go through the built-in `/resume` and
 * `/move`, the only commands that change the project directory. omp 19.2 lets
 * an extension set the composer text but not submit it: attach reuses the
 * Enter that picked the row, "new here" leaves `/move` in the composer.
 */
export async function showAgentsView(ctx: ExtensionCommandContext): Promise<void> {
	if (!ctx.hasUI || ctx.mode !== "tui") {
		ctx.ui.notify("sessions-view needs the interactive TUI", "warning");
		return;
	}

	const manager = ctx.sessionManager as SessionManager;
	const sessionDir = manager.getLaunchSessionDir?.() ?? manager.getSessionDir();
	const agentDir = getAgentDir();
	let listing: PickerListing;
	let pins: Set<string>;
	let cursor: Cursor | undefined;
	let initialUndo: ArchivedSessionMeta[];
	try {
		await archiveQueue;
		[listing, pins, initialUndo, cursor] = await Promise.all([
			SessionManager.listAllForPicker(undefined, sessionDir),
			loadPinnedSessionIds(),
			loadArchiveHistory(archiveDir()).catch(error => {
				ctx.ui.notify(`Trash unavailable: ${String(error)}`, "warning");
				return [];
			}),
			loadCursor(agentDir).catch(error => {
				ctx.ui.notify(`Could not load last selection: ${String(error)}`, "warning");
				return undefined;
			}),
		]);
	} catch (error) {
		ctx.ui.notify(`Could not list sessions: ${error instanceof Error ? error.message : String(error)}`, "error");
		return;
	}
	const hooks: ViewHooks = {
		reload: async () => (await SessionManager.listAllForPicker(undefined, sessionDir)).complete,
		rename: async (session, title) => {
			if (session.path !== manager.getSessionFile()) {
				const renamed = await SessionManager.renameSessionTitle(session.path, title, { cwd: session.cwd });
				if (!renamed) throw new Error("Session is in use or no longer available");
				return renamed;
			}
			const release = new FileSessionStorage().claimSession(session.id, session.path);
			if (!release) throw new Error("Session is in use by another omp process");
			try {
				if (!(await manager.setSessionName(title, "user"))) throw new Error("Could not rename current session");
				return manager.getSessionName() ?? title;
			} finally {
				release();
			}
		},
		stop: async path => {
			if (path !== ctx.sessionManager.getSessionFile()) {
				return { ok: false, note: "Only the open session's run can be stopped; other sessions run in their own omp process" };
			}
			if (ctx.isIdle()) return { ok: false, note: "Session is idle — press Ctrl+X to archive" };
			ctx.abort();
			return { ok: true, note: "Stopped · press Ctrl+X to archive" };
		},
		archive: meta => archiveSessionFile(ctx, meta),
		restore: meta => restoreArchivedMeta(meta),
	};

	let viewRef: WorkbenchAgentsView | undefined;
	const result = await ctx.ui.custom<ViewResult | undefined>((ui, _theme, _keybindings, done) => {
		const view = new WorkbenchAgentsView(
			listing.sessions,
			cursor,
			pins,
			ctx.sessionManager.getSessionFile(),
			ctx.sessionManager.getCwd(),
			!ctx.isIdle(),
			hooks,
			ctx.ui.theme,
			() => ui.size().rows,
			() => ui.requestRender(),
			done,
			initialUndo,
		);
		active = view;
		viewRef = view;
		void view.populate(listing.complete);
		return view;
	}, { overlay: true, fullscreen: true }).finally(() => {
		if (active === viewRef) active = undefined;
	});
	const selection = viewRef?.cursor;
	if (selection && (selection.id !== cursor?.id || selection.cwd !== cursor.cwd)) {
		try {
			await saveCursor(agentDir, selection);
		} catch (error) {
			ctx.ui.notify(`Could not remember selection: ${String(error)}`, "warning");
		}
	}

	if (!result) {
		const count = viewRef?.archivedCount ?? 0;
		if (count > 0) {
			ctx.ui.notify(
				`Archived ${count} ${count === 1 ? "session" : "sessions"} · run /undo-archive (or press u in sessions view) to undo`,
				"info",
			);
		}
		return;
	}
	if (result.kind === "new") {
		const here = ctx.sessionManager.getCwd();
		let target = result.cwd && resolve(result.cwd) !== resolve(here) ? result.cwd : undefined;
		if (target && !(await stat(target).then(s => s.isDirectory(), () => false))) {
			ctx.ui.notify(`${target} no longer exists; new session starts in ${here}`, "warning");
			target = undefined;
		}
		try {
			await ctx.waitForIdle();
			const created = await ctx.newSession();
			if (created.cancelled) {
				ctx.ui.notify("New session cancelled", "warning");
				return;
			}
		} catch (error) {
			ctx.ui.notify(`Could not start a new session: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		} finally {
			ensureInputRouter(ctx);
		}
		if (target) {
			pendingMoveCleanup?.();
			const command = `/move "${target}"`;
			ctx.ui.setEditorText(command);
			ctx.ui.setStatus("sessions-view", `⏎ move this new session to ${shortCwd(target)} · Esc keeps ${shortCwd(here)}`);
			// Terminals that echo the draft back on submit (Tern sends the editor's own
			// text) can deliver a stale or re-escaped `/move`; normalize any `/move`
			// submission to the exact command, once.
			let done = false;
			let release = (): void => {};
			let offCancel: (() => void) | undefined;
			const timer = ctx.setTimeout(() => release(), 60_000);
			release = () => {
				if (done) return;
				done = true;
				if (pendingMoveCleanup === release) pendingMoveCleanup = undefined;
				ctx.ui.setStatus("sessions-view", undefined);
				ctx.ui.composer?.setSubmitTransform(undefined);
				ctx.clearTimer(timer);
				offCancel?.();
			};
			pendingMoveCleanup = release;
			offCancel = ctx.ui.onTerminalInput(data => {
				const keys = viewKeys(data);
				if (keys.length === 1 && (keys[0].id === "escape" || keys[0].id === "ctrl+c")) {
					release();
				}
				return undefined;
			});
			ctx.ui.composer?.setSubmitTransform(text => {
				release();
				return text.trim().startsWith("/move") ? command : text;
			});
			ctx.ui.notify(`New session started in ${here} · press Enter to move it to ${target}`, "info");
		}
		return;
	}
	if (result.kind === "archive-current") {
		if (!getDropSession(ctx)) {
			ctx.ui.notify("This omp build cannot delete sessions from an extension", "warning");
			return;
		}
		const exists = await stat(result.session.path).then(
			() => true,
			() => false,
		);
		if (!exists) {
			ctx.ui.notify("Session file is gone", "warning");
			return;
		}
		try {
			await ctx.waitForIdle();
			const created = await ctx.newSession();
			if (created.cancelled) {
				ctx.ui.notify("Archive cancelled", "warning");
				return;
			}
		} catch (error) {
			ctx.ui.notify(`Could not switch session before archiving: ${error instanceof Error ? error.message : String(error)}`, "error");
			return;
		} finally {
			ensureInputRouter(ctx);
		}
		const outcome = await archiveSessionFile(ctx, toArchivedMeta(result.session));
		ctx.ui.notify(
			outcome.ok
				? `${outcome.note} · started a new session · run /undo-archive (or press u in sessions view) to undo`
				: outcome.note,
			outcome.ok ? "info" : "warning",
		);
		return;
	}
	if (result.submitted) return;
	if (result.path === ctx.sessionManager.getSessionFile()) {
		ctx.ui.notify("Already in this session", "info");
		return;
	}
	try {
		const switched = await ctx.switchSession(result.path);
		if (switched.cancelled) ctx.ui.notify("Session switch cancelled", "warning");
	} catch (error) {
		ctx.ui.notify(`Could not switch session: ${error instanceof Error ? error.message : String(error)}`, "error");
	} finally {
		ensureInputRouter(ctx);
	}
}

export function registerAgentsView(pi: ExtensionAPI): void {
	pi.on("session_switch", () => pendingMoveCleanup?.());
	pi.on("session_shutdown", () => pendingMoveCleanup?.());
	pi.registerCommand("sessions-view", {
		description: "All-project session browser with preview and attach",
		handler: async (_args, ctx) => showAgentsView(ctx),
	});
	pi.registerCommand("undo-archive", {
		description: "Restore the most recently archived session",
		handler: async (_args, ctx) => {
			await archiveQueue;
			const history = await loadArchiveHistory(archiveDir());
			const latest = history.at(-1);
			if (!latest) {
				ctx.ui.notify("No archived sessions to restore", "info");
				return;
			}
			const outcome = await restoreArchivedMeta(latest);
			if (!outcome.ok) {
				ctx.ui.notify(outcome.note, "warning");
				return;
			}
			ctx.ui.notify(`${outcome.note} · open sessions view (← / Alt+A) or /resume ${latest.id}`, "info");
		},
	});
}
