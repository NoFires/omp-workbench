import { stripVTControlCharacters } from "node:util";
import { homedir } from "node:os";
import { basename, extname, isAbsolute, sep } from "node:path";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { makeTrackingPath } from "./file-history.ts";
import type { RestoreResult } from "./types.ts";

const HOME = homedir();

/** Avoid ../ ladders for external edits and preserve the filename on narrow terminals. */
export function fileLabel(file: string, cwd: string, width: number): string {
	const path = makeTrackingPath(cwd, file);
	const homeRelative = isAbsolute(path) && path.startsWith(HOME + sep) ? `~${path.slice(HOME.length)}` : path;
	const label = stripVTControlCharacters(homeRelative).replace(/\s+/g, " ");
	if (visibleWidth(label) <= width) return label;
	const name = basename(label);
	const marker = `…${sep}`;
	if (visibleWidth(marker + name) > width) {
		if (visibleWidth(name) <= width) return name;
		const ext = extname(name);
		const space = width - visibleWidth(ext);
		return space >= 3 ? truncate(name, space, "…") + ext : truncate(name, width, "…");
	}
	let tail = name;
	let remaining = width - visibleWidth(marker + tail);
	const parts = label.split(sep);
	for (let i = parts.length - 2; i > 0; i--) {
		const size = visibleWidth(parts[i]!) + 1;
		if (size > remaining) break;
		tail = `${parts[i]}${sep}${tail}`;
		remaining -= size;
	}
	return marker + tail;
}

export function restoreSummary(result: RestoreResult, cwd: string): string {
	const count = result.changedFiles.length;
	const names = result.changedFiles.slice(0, 3).map(file => fileLabel(file, cwd, 40));
	if (count > 3) names.push(`and ${count - 3} more`);
	const files = names.length > 0 ? `: ${names.join(", ")}` : "";
	const errors = result.errors.length > 0 ? `, ${result.errors.length} failed` : "";
	return `${count} ${count === 1 ? "file" : "files"} restored${files}${errors}`;
}
