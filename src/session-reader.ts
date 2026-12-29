import type { SessionInfo } from "@oh-my-pi/pi-coding-agent";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { sessionName } from "./agents-format";
import { redactSecrets } from "./redact.ts";
import {
	type Direction,
	findTranscript,
	plainText,
	readTranscript,
	type TranscriptHit,
	type TranscriptMessage,
} from "./transcript";
import type { ViewKey, ViewTheme } from "./ui";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function label(session: SessionInfo): string {
	const name = sessionName(
		session.title && redactSecrets(plainText(session.title)),
		session.title?.trim() ? "" : redactSecrets(plainText(session.firstMessage)),
		plainText(session.id),
	);
	return name.replaceAll("\n", " ");
}

function edit(query: string, { id, text }: ViewKey): string {
	if (id === "ctrl+u") return "";
	if (id === "backspace") {
		const last = graphemes.segment(query).containing(query.length - 1);
		return last ? query.slice(0, last.index) : query;
	}
	if (id === "space") return query + " ";
	return text ? query + plainText(text).replaceAll("\n", " ") : query;
}

function motion(id: string, page: number): number {
	switch (id) {
		case "up": return -1;
		case "down": return 1;
		case "pageUp": return -page;
		case "pageDown": return page;
		default: return 0;
	}
}

function readError(error: unknown): string {
	const code = (error as NodeJS.ErrnoException).code;
	if (code === "ENOENT") return "Session file missing.";
	if (code === "EACCES" || code === "EPERM") return "Permission denied reading session.";
	return "Could not read session file.";
}

interface Panel {
	title: string;
	status: string;
	rows: string[];
	hints: string;
}

interface Block {
	message: TranscriptMessage;
	starts: number[];
}

/** Row offsets preserve hard breaks, indentation and the exact location of a search hit across soft wraps. */
function layout(message: TranscriptMessage, width: number): Block {
	const { text } = message;
	const starts = [0];
	let start = 0;
	while (start < text.length) {
		const lf = text.indexOf("\n", start);
		const end = lf < 0 ? text.length : lf;
		const line = text.slice(start, end);
		if (line.length > width && /^[ -~]+$/.test(line)) {
			for (let i = start + width; i < end; i += width) starts.push(i);
		} else if (visibleWidth(line) > width) {
			let cells = 0;
			for (const { index, segment } of graphemes.segment(line)) {
				const size = visibleWidth(segment);
				if (cells + size > width) {
					starts.push(start + index);
					cells = 0;
				}
				cells += size;
			}
		}
		if (lf < 0) break;
		start = lf + 1;
		starts.push(start);
	}
	return { message, starts };
}

function rowAt(starts: number[], index: number): number {
	let low = 0;
	let high = starts.length;
	while (low + 1 < high) {
		const mid = Math.floor((low + high) / 2);
		if (starts[mid] <= index) low = mid;
		else high = mid;
	}
	return low;
}

/** A sliding window of whole messages, with byte cursors at both edges. */
class History {
	readonly #session: SessionInfo;
	readonly #name: string;
	readonly #render: () => void;
	#blocks: Block[] = [];
	#total = 0;
	#top = 0;
	#page = 1;
	#width = 0;
	#older = true;
	#newer = false;
	#read?: AbortController;
	#finding?: AbortController;
	#draft?: string;
	#query: string;
	#hit?: TranscriptHit;
	#notice = "";

	constructor(session: SessionInfo, render: () => void, query = "", hit?: TranscriptHit) {
		this.#session = session;
		this.#name = label(session);
		this.#render = render;
		this.#query = query;
		this.#hit = hit;
		this.#newer = !!hit;
	}

	dispose(): void {
		this.#read?.abort();
		this.#finding?.abort();
	}

	#jump(target: "home" | "end" | TranscriptHit): void {
		this.#read?.abort();
		this.#read = undefined;
		this.#blocks = [];
		this.#top = this.#total = 0;
		this.#older = target !== "home";
		this.#newer = target !== "end";
		this.#hit = typeof target === "object" ? target : undefined;
		this.#notice = "";
	}

	async #extend(direction: Direction): Promise<void> {
		const controller = new AbortController();
		this.#read = controller;
		const { signal } = controller;
		const older = direction === "older";
		const target = this.#blocks.length === 0 ? this.#hit : undefined;
		const cursor = older ? this.#blocks[0]?.message.start : this.#blocks.at(-1)?.message.end ?? target?.start;
		const blocks: Block[] = [];
		let added = 0;
		let exhausted = true;
		try {
			for await (const message of readTranscript(this.#session.path, direction, signal, cursor)) {
				if (signal.aborted) return;
				const block = layout(message, this.#width);
				blocks.push(block);
				added += block.starts.length;
				if (added >= this.#page * 2) {
					exhausted = false;
					break;
				}
			}
			if (signal.aborted) return;
			if (target && (blocks[0]?.message.start !== target.start || blocks[0].message.end !== target.end)) {
				this.#notice = "Session changed. Search again.";
				this.#older = this.#newer = false;
			} else {
				if (older) {
					this.#blocks = blocks.reverse().concat(this.#blocks);
					this.#top += added;
					this.#older = !exhausted;
				} else {
					this.#blocks.push(...blocks);
					this.#newer = !exhausted;
					if (target) this.#top += rowAt(blocks[0].starts, target.index);
				}
				this.#total += added;
			}
		} catch (error) {
			if (signal.aborted) return;
			this.#notice = readError(error);
			this.#older = this.#newer = false;
		}
		this.#read = undefined;
		this.#render();
	}

	#window(width: number, page: number): number {
		const bottom = !this.#newer && this.#top + this.#page >= this.#total;
		if (width !== this.#width) {
			this.#read?.abort();
			this.#read = undefined;
			this.#width = width;
			let old = 0;
			let next = 0;
			const anchor = this.#top;
			for (const block of this.#blocks) {
				const starts = layout(block.message, width).starts;
				if (old <= anchor && anchor < old + block.starts.length) {
					this.#top = next + rowAt(starts, block.starts[anchor - old]);
				}
				old += block.starts.length;
				next += starts.length;
				block.starts = starts;
			}
			this.#total = next;
			if (bottom) this.#top = next - page;
		}
		if (bottom && page !== this.#page) this.#top = this.#total - page;
		this.#page = page;
		if (!this.#newer) this.#top = Math.min(this.#top, this.#total - page);
		if (!this.#older) this.#top = Math.max(this.#top, 0);
		if (!this.#read) {
			if (this.#older && this.#top < 0 && (this.#total || !this.#newer)) void this.#extend("older");
			else if (this.#newer && (!this.#total || this.#top + page > this.#total)) void this.#extend("newer");
		}
		const top = Math.max(0, Math.min(this.#top, this.#total - page));
		// Keep a page of scrollback on each side. Never drop the boundary of an in-flight read.
		if (this.#read) return top;
		while (this.#blocks.length && this.#total - this.#blocks.at(-1)!.starts.length >= top + page * 2) {
			this.#total -= this.#blocks.pop()!.starts.length;
			this.#newer = true;
		}
		while (this.#blocks.length && this.#blocks[0].starts.length <= this.#top - page) {
			const removed = this.#blocks.shift()!.starts.length;
			this.#total -= removed;
			this.#top -= removed;
			this.#older = true;
		}
		return this.#top;
	}

	async #find(direction: Direction, cursor?: number): Promise<void> {
		this.#finding?.abort();
		this.#finding = new AbortController();
		const { signal } = this.#finding;
		try {
			const hit = await findTranscript(this.#session.path, this.#query, signal, direction, cursor);
			if (signal.aborted) return;
			if (hit) this.#jump(hit);
			else this.#notice = cursor === undefined ? "No matches." : `No ${direction} matches.`;
		} catch (error) {
			if (signal.aborted) return;
			this.#notice = readError(error);
		}
		this.#finding = undefined;
		this.#render();
	}

	/** Escape falls through to the session list or search results unless editing a local query. */
	handle(key: ViewKey): boolean {
		const { id, text } = key;
		if (this.#draft !== undefined) {
			if (id === "escape") this.#draft = undefined;
			else if (id === "enter" && this.#draft.trim()) {
				this.#query = this.#draft.trim();
				this.#draft = undefined;
				this.#hit = undefined;
				void this.#find("older");
			} else this.#draft = edit(this.#draft, key);
			return true;
		}
		if (id === "escape") return false;
		const delta = motion(id, this.#page);
		if (delta || id === "home" || id === "end" || id === "/" || text === "/") {
			this.#finding?.abort();
			this.#finding = undefined;
			if (delta) this.#top += delta;
			else if (id === "home" || id === "end") this.#jump(id);
			else this.#draft = "";
		} else if (this.#query && (id === "n" || id === "shift+n" || text === "N")) {
			const newer = id === "shift+n" || text === "N";
			void this.#find(newer ? "newer" : "older", newer ? this.#hit?.end : this.#hit?.start);
		}
		return true;
	}

	panel(width: number, page: number, theme: ViewTheme): Panel {
		let skip = this.#window(Math.max(2, width - 2), page);
		const rows: string[] = [];
		for (const { message, starts } of this.#blocks) {
			if (skip >= starts.length) {
				skip -= starts.length;
				continue;
			}
			const user = message.role === "user";
			const hit = message.start === this.#hit?.start ? rowAt(starts, this.#hit.index) : -1;
			for (let i = skip; i < starts.length && rows.length < page; i++) {
				const prefix = i ? "  " : theme.fg(user ? "accent" : "muted", user ? "❯ " : "● ");
				const text = message.text.slice(starts[i], starts[i + 1]).replace(/\n$/, "");
				const line = prefix + theme.fg(user ? "text" : "muted", text);
				rows.push(i === hit ? theme.bg("selectedBg", line) : line);
			}
			if (rows.length >= page) break;
			skip = 0;
		}
		const latest = !this.#newer && this.#top + page >= this.#total;
		const edge = latest ? " · Latest" : !this.#older && !this.#top ? " · Start" : "";
		let status = this.#notice || (rows.length ? `❯ User  ● Assistant${edge}` : "No messages yet.");
		if (this.#read) status = "Loading…";
		if (this.#finding) status = "Searching…";
		if (this.#draft !== undefined) status = `Find: ${redactSecrets(this.#draft)}▏`;
		else if (this.#query) status += ` · ${redactSecrets(this.#query)}`;
		return {
			title: `History · Read only · ${this.#name}`,
			status,
			rows,
			hints: this.#draft !== undefined ? "Enter find newest · Esc cancel" :
				`↑↓ scroll · PgUp/PgDn · Home/End · / find${this.#query ? " · n/N older/newer" : ""} · Esc back`,
		};
	}
}

interface Search {
	controller: AbortController;
	results: { session: SessionInfo; name: string; hit: TranscriptHit }[];
	scanned: number;
	failed: number;
	selected: number;
}

/** A read-only view. No SessionManager is opened, even when following a search result. */
export class SessionReader {
	readonly #sessions: readonly SessionInfo[];
	readonly #theme: ViewTheme;
	readonly #render: () => void;
	readonly #close: () => void;
	#history?: History;
	#search?: Search;
	#query = "";
	#page = 1;
	#disposed = false;

	constructor(
		sessions: readonly SessionInfo[], initial: SessionInfo | undefined, theme: ViewTheme,
		requestRender: () => void, close: () => void,
	) {
		this.#sessions = sessions;
		this.#theme = theme;
		this.#render = requestRender;
		this.#close = close;
		if (initial) this.#history = new History(initial, requestRender);
	}

	dispose(): void {
		this.#disposed = true;
		this.#history?.dispose();
		this.#search?.controller.abort();
	}

	/** Keep only the newest hit per session. n/N seek to adjacent hits on demand. */
	async #run(query: string): Promise<void> {
		const search: Search = { controller: new AbortController(), results: [], scanned: 0, failed: 0, selected: 0 };
		this.#search = search;
		const { signal } = search.controller;
		let last = 0;
		for (const session of this.#sessions) {
			try {
				const hit = await findTranscript(session.path, query, signal);
				if (signal.aborted) return;
				if (hit) search.results.push({ session, name: label(session), hit });
			} catch {
				if (signal.aborted) return;
				search.failed++;
			}
			search.scanned++;
			const now = Date.now();
			if (!this.#history && (now - last >= 50 || search.scanned === this.#sessions.length)) {
				last = now;
				this.#render();
			}
		}
	}

	handle(key: ViewKey): void {
		if (this.#disposed) return;
		const { id } = key;
		const search = this.#search;
		if (id === "ctrl+c") return this.#close();
		if (this.#history) {
			if (!this.#history.handle(key)) {
				if (!search) return this.#close();
				this.#history.dispose();
				this.#history = undefined;
			}
		} else if (id === "escape") return this.#close();
		else if (id === "enter") {
			const result = search?.results[search.selected];
			if (result) this.#history = new History(result.session, this.#render, this.#query.trim(), result.hit);
			else if (this.#query.trim() && (!search || search.scanned === this.#sessions.length)) void this.#run(this.#query);
		} else if (search && (motion(id, this.#page) || id === "home" || id === "end")) {
			const last = Math.max(0, search.results.length - 1);
			const next = id === "home" ? 0 : id === "end" ? last : search.selected + motion(id, this.#page);
			search.selected = Math.max(0, Math.min(last, next));
		} else {
			const query = edit(this.#query, key);
			if (query !== this.#query) {
				search?.controller.abort();
				this.#search = undefined;
				this.#query = query;
			}
		}
		this.#render();
	}

	#results(width: number): Panel {
		const search = this.#search;
		const total = this.#sessions.length;
		const rows: string[] = [];
		let title = `Full-text search · ${total} sessions`;
		if (search) {
			const { selected, results, scanned, failed } = search;
			title = `Full-text search · ${results.length ? selected + 1 : 0}/${results.length} matched sessions`;
			if (scanned < total) title += ` · Searching ${scanned}/${total}…`;
			if (failed) title += ` · ${failed} unreadable`;
			const top = Math.max(0, Math.min(results.length - this.#page, selected - Math.floor(this.#page / 2)));
			for (let i = top; i < results.length && rows.length < this.#page; i++) {
				const { name, hit } = results[i];
				const lead = truncate(name, Math.max(1, Math.floor(width / 3)), "…");
				const row = `${i === selected ? "›" : " "} ${lead} · ${hit.role === "user" ? "❯" : "●"} ${hit.excerpt}`;
				rows.push(i === selected ? this.#theme.bg("selectedBg", row) : row);
			}
			if (!results.length) rows.push(scanned < total ? "Searching…" : "No matches.");
		} else rows.push(total ? "Search user and assistant messages, including before compaction." : "No sessions.");
		return {
			title,
			status: `❯ ${redactSecrets(this.#query)}▏`,
			rows,
			hints: `Enter ${search?.results.length ? "read newest hit" : "search"} · ↑↓ move · PgUp/PgDn · Ctrl+U clear · Esc back`,
		};
	}

	render(width: number, height: number): string[] {
		if (this.#disposed || width <= 0 || height <= 0) return [];
		this.#page = Math.max(1, height - 3);
		const { title, status, rows, hints } = this.#history?.panel(width, this.#page, this.#theme) ?? this.#results(width);
		const lines: string[] = [];
		if (height >= 3) lines.push(this.#theme.bold(this.#theme.fg("accent", title)));
		lines.push(this.#theme.fg("muted", status));
		if (height >= 2) lines.push(...rows);
		if (height >= 4) {
			while (lines.length < height - 1) lines.push("");
			lines.push(this.#theme.fg("dim", hints));
		}
		return lines.map(line => truncate(line, width, "…"));
	}
}
