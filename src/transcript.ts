import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { stripVTControlCharacters } from "node:util";
import { redactSecrets } from "./redact.ts";

const CHUNK = 128 * 1024;

export type Direction = "older" | "newer";

/** Byte positions in the journal, not string indices. `end` includes the line terminator. */
export interface TranscriptMessage {
	start: number;
	end: number;
	role: "user" | "assistant";
	text: string;
}

/** Keep indentation and hard line breaks, but never pass terminal controls through to a rows view. */
export function plainText(text: string): string {
	return stripVTControlCharacters(text)
		.replace(/\r\n?|[\u2028\u2029]/g, "\n")
		.replace(/\t/g, "    ")
		.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "");
}

function parseMessage(bytes: Buffer, start: number, end: number): TranscriptMessage | undefined {
	// Most bytes in a journal belong to tools, provider state and compactions.
	const line = bytes.toString("utf8");
	if (!/"role"\s*:\s*"(?:user|assistant)"/.test(line) && !line.includes("\\u")) return;
	let entry;
	try {
		entry = JSON.parse(line);
	} catch {
		return; // A malformed or still-being-written record must not hide its neighbors.
	}
	if (entry?.type !== "message" || entry.hidden || entry.message?.hidden) return;
	const role = entry.message?.role;
	if (role !== "user" && role !== "assistant") return;
	const content = entry.message.content;
	let text = "";
	if (typeof content === "string") text = content;
	else if (Array.isArray(content)) {
		for (const part of content) {
			if (part?.type !== "text" || part.hidden || typeof part.text !== "string") continue;
			text += part.text;
		}
	}
	text = plainText(text);
	if (role === "assistant") text = text.replace(/^↳ [^\n]*(?:\n+|$)/, "");
	if (!text.trim()) return;
	return { start, end, role, text: redactSecrets(text) };
}

/**
 * Walk complete JSONL records in either direction, starting at a message boundary.
 * Split on LF bytes before decoding so even reverse scans preserve split UTF-8.
 * Only a chunk and the current record are needed, regardless of journal length.
 */
export async function* readTranscript(
	path: string,
	direction: Direction,
	signal: AbortSignal,
	cursor?: number,
): AsyncGenerator<TranscriptMessage> {
	signal.throwIfAborted();
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		const stat = await file.stat();
		if (!stat.isFile()) throw new Error("Not a session file");
		const reverse = direction === "older";
		let position = cursor ?? (reverse ? stat.size : 0);
		if (position > stat.size) throw new Error("Session changed while reading");
		let boundary = position;
		const parts: Buffer[] = [];
		function finish(part: Buffer, next: number): TranscriptMessage | undefined {
			const start = reverse ? next : boundary;
			const end = reverse ? boundary : next;
			boundary = next;
			if (!parts.length) return part.length ? parseMessage(part, start, end) : undefined;
			if (part.length) parts.push(part);
			const record = parts.length === 1 ? parts[0] : Buffer.concat(reverse ? parts.reverse() : parts);
			parts.length = 0;
			return parseMessage(record, start, end);
		}
		while (reverse ? position > 0 : position < stat.size) {
			const start = reverse ? Math.max(0, position - CHUNK) : position;
			const end = reverse ? position : Math.min(stat.size, position + CHUNK);
			const bytes = Buffer.allocUnsafe(end - start);
			let filled = 0;
			while (filled < bytes.length) {
				signal.throwIfAborted();
				const { bytesRead } = await file.read(bytes, filled, bytes.length - filled, start + filled);
				if (!bytesRead) throw new Error("Session changed while reading");
				filled += bytesRead;
			}
			position = reverse ? start : end;
			let edge = reverse ? bytes.length : 0;
			while (reverse ? edge > 0 : edge < bytes.length) {
				signal.throwIfAborted();
				const lf = reverse ? bytes.lastIndexOf(10, edge - 1) : bytes.indexOf(10, edge);
				if (lf === -1) {
					parts.push(reverse ? bytes.subarray(0, edge) : bytes.subarray(edge));
					break;
				}
				const part = reverse ? bytes.subarray(lf + 1, edge) : bytes.subarray(edge, lf);
				const message = finish(part, start + lf + 1);
				if (message) yield message;
				edge = reverse ? lf : lf + 1;
			}
		}
		signal.throwIfAborted();
		if (parts.length) {
			const message = finish(Buffer.alloc(0), position);
			if (message) yield message;
		}
	} finally {
		await file.close();
	}
}

export interface TranscriptHit {
	start: number;
	end: number;
	role: TranscriptMessage["role"];
	index: number;
	excerpt: string;
}

/** One hit per matching message. The next search can resume at its start or end. */
export async function findTranscript(
	path: string,
	query: string,
	signal: AbortSignal,
	direction: Direction = "older",
	cursor?: number,
): Promise<TranscriptHit | undefined> {
	const needle = query.trim().replaceAll("\n", " ");
	if (!needle) return;
	const literal = new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
	for await (const { start, end, role, text } of readTranscript(path, direction, signal, cursor)) {
		const index = text.replaceAll("\n", " ").search(literal);
		if (index === -1) continue;
		// Detach the short snippet: a substring can otherwise keep a huge message alive per result.
		const snippet = Buffer.from(text.slice(Math.max(0, index - 18), index + 120)).toString("utf8");
		const excerpt = (index > 18 ? "…" : "") + snippet.replace(/\s+/g, " ").trim();
		return { start, end, role, index, excerpt };
	}
}
