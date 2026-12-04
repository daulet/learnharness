// The app owns a single synchronous graph writer. A published journal is the
// commit point. Every subsequent graph read or mutation finishes its replay.
import fs from "node:fs";
import path from "node:path";
import { GRAPH_FORMAT_FILE, LEDGER_FILES, PATHS, POSITIONS_FILE, SOURCES_FILE } from "../../config.ts";
import { GraphCommitPendingError } from "../core/ports.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

const journal = path.join(/* turbopackIgnore: true */ PATHS.graph, ".graph-transaction.json");
const targets = new Map([GRAPH_FORMAT_FILE, ...Object.values(LEDGER_FILES), POSITIONS_FILE, SOURCES_FILE].map(file => [path.basename(file), file]));
type Change = { name: string; text: string; offset?: number };
interface Transaction {
	changes: Map<string, Change>;
	original: Map<string, string | undefined>;
	validated: Set<string>;
}
let pending: Transaction | undefined;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function inGraphTransaction(): boolean {
	return pending !== undefined;
}

function readOptional(file: string): string | undefined {
	try {
		const bytes = fs.readFileSync(file);
		try { return utf8.decode(bytes); } catch (cause) { throw new Error(`Invalid UTF-8 in ${file}`, { cause }); }
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT" && !fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
		throw error;
	}
}

export function readGraphText(file: string): string | undefined {
	if (!pending) return readOptional(file);
	const change = pending.changes.get(file);
	if (change && change.offset === undefined) return change.text;
	if (!pending.original.has(file)) pending.original.set(file, readOptional(file));
	const original = pending.original.get(file);
	return change ? (original ?? "") + change.text : original;
}

export function graphFileValidated(file: string): boolean {
	return pending?.validated.has(file) ?? false;
}

export function markGraphFileValidated(file: string): void {
	pending?.validated.add(file);
}

export function appendGraphText(file: string, text: string): void {
	if (!pending) {
		fs.appendFileSync(file, appendPoint(file).separator + text);
		return;
	}
	const change = pending.changes.get(file);
	if (change) change.text += text;
	else {
		const { offset, separator } = appendPoint(file);
		pending.changes.set(file, { name: path.basename(file), text: separator + text, offset });
	}
}

// Inspect only the last byte. Existing ledgers may lack a final newline.
function appendPoint(file: string): { offset: number; separator: string } {
	const stat = fs.lstatSync(file, { throwIfNoEntry: false });
	if (!stat) return { offset: 0, separator: "" };
	if (!stat.isFile()) throw new Error(`Expected a graph ledger file at ${file}`);
	if (!stat.size) return { offset: 0, separator: "" };
	const fd = fs.openSync(file, "r");
	try {
		const tail = Buffer.alloc(1);
		if (fs.readSync(fd, tail, 0, 1, stat.size - 1) !== 1) throw new Error(`Graph ledger changed while reading ${file}`);
		return { offset: stat.size, separator: tail[0] === 10 ? "" : "\n" };
	} finally { fs.closeSync(fd); }
}

export function replaceGraphText(file: string, text: string, allowInPlaceFallback = false): void {
	if (pending) pending.changes.set(file, { name: path.basename(file), text });
	else writeFileAtomicSync(file, text, { allowInPlaceFallback });
}

function syncDirectory(): void {
	if (process.platform === "win32") return; // Windows cannot open a directory handle with fs.openSync.
	const fd = fs.openSync(PATHS.graph, "r");
	try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

// Recovery may find any prefix of a previous append, including the entire
// suffix. Verify those bytes and write only the remainder at its original end.
function replayAppend(file: string, offset: number, text: string): void {
	const bytes = Buffer.from(text);
	const fd = fs.openSync(file, fs.constants.O_RDWR | (offset === 0 ? fs.constants.O_CREAT : 0) | (fs.constants.O_NOFOLLOW ?? 0));
	try {
		const stat = fs.fstatSync(fd);
		const present = stat.size - offset;
		if (!stat.isFile() || present < 0 || present > bytes.length) throw new Error(`Graph transaction: unexpected length for ${file}`);
		if (present > 0) {
			const prior = Buffer.alloc(present);
			let end = 0;
			while (end < present) {
				const count = fs.readSync(fd, prior, end, present - end, offset + end);
				if (!count) break;
				end += count;
			}
			if (end !== present || !prior.equals(bytes.subarray(0, end))) throw new Error(`Graph transaction: conflicting bytes in ${file}`);
		}
		let written = present;
		while (written < bytes.length) {
			const count = fs.writeSync(fd, bytes, written, bytes.length - written, offset + written);
			if (!count) throw new Error(`Graph transaction: short write to ${file}`);
			written += count;
		}
		fs.fsyncSync(fd);
	} finally { fs.closeSync(fd); }
}

function apply(changes: Change[]): void {
	for (const change of changes) {
		const file = targets.get(change.name)!;
		if (change.offset === undefined) {
			writeFileAtomicSync(file, change.text);
			removeLeftoverTemps(file);
		} else replayAppend(file, change.offset, change.text);
	}
	syncDirectory();
	fs.unlinkSync(journal);
	removeLeftoverTemps(journal);
	syncDirectory();
}

export function recoverGraphTransaction(): boolean {
	if (pending || !fs.lstatSync(journal, { throwIfNoEntry: false })) return false;
	const raw = readOptional(journal);
	if (raw === undefined) return false;
	let record;
	try { record = JSON.parse(raw); } catch (cause) { throw new Error(`Invalid graph transaction journal at ${journal}`, { cause }); }
	const names = new Set<string>();
	if (record?.version !== 1 || !Array.isArray(record.changes) || !record.changes.length) {
		throw new Error(`Invalid graph transaction journal at ${journal}`);
	}
	for (const change of record.changes) {
		const validOffset = change?.offset === undefined || (
			typeof change.name === "string" && change.name.endsWith(".jsonl") && Number.isSafeInteger(change.offset) && change.offset >= 0
		);
		if (!change || !targets.has(change.name) || names.has(change.name) || typeof change.text !== "string" || !validOffset) {
			throw new Error(`Invalid graph transaction entry at ${journal}`);
		}
		names.add(change.name);
	}
	apply(record.changes);
	return true;
}

export function graphTransaction<T>(body: () => T): T {
	if (pending) return body();
	pending = { changes: new Map(), original: new Map(), validated: new Set() };
	try {
		const result = body();
		for (const [file, change] of pending.changes) {
			if (targets.get(change.name) !== file) throw new Error(`Unsupported graph transaction target: ${file}`);
		}
		const changes = [...pending.changes.values()];
		if (changes.length) {
			fs.mkdirSync(PATHS.graph, { recursive: true });
			writeFileAtomicSync(journal, JSON.stringify({ version: 1, changes }), { mode: 0o600 });
			try {
				syncDirectory();
				apply(changes);
			} catch (cause) { throw new GraphCommitPendingError(result, cause); }
		}
		return result;
	} finally { pending = undefined; }
}
