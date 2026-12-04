/**
 * GraphStore — the fs JSONL adapter: the append-only ledgers at
 * config.LEDGER_FILES (contracts.ts "v1 emission").
 *   nodes.jsonl     GraphNode        — one line per node write: the FIRST
 *                                      line for an id defines it; a later
 *                                      line with a REPEATED id is a
 *                                      link-append (session phrasings join
 *                                      aliases, provenance unions); reads
 *                                      merge by id (core/graph.ts getGraph)
 *   chains.jsonl    GraphChain       — one line per chain ASSERTION (a second
 *                                      session asserting the same
 *                                      (premises, conclusion) appends
 *                                      another line; readers merge)
 *   sessions.jsonl  SessionCheckpoint— emission checkpoints (foldedAt)
 *   coverage.jsonl  CoverageEntry    — per-message extraction coverage
 *
 * CHAINS-PRIMARY (owner, 2026-09-30): there is NO edges ledger — the edge
 * view (implication nodes + untyped arrows) is derived in core/graph.ts on
 * every read and never persisted. A stale edges.jsonl left by a pre-chains
 * build is deleted once, here, at adapter load (same doctrine as the
 * events-ledger purge below).
 *
 * Plus config.SOURCES_FILE (sources.json): the imported-notes bookkeeping
 * (NOT a ledger) — one JSON map, src-id → NotesSource, read-modify-write
 * like a chat file. The format-agnostic front door (2026-09-13).
 *
 * Implements core/ports.ts GraphStore. data/graph/* is exclusively this
 * adapter's. Reads are strict against the contracts.ts shapes (the 2026-09-02
 * graph redesign): corrupt lines are skipped, never guessed at — the ledgers
 * are the source of truth and everything else is derived (core/graph.ts,
 * which takes this port as a parameter). Same idioms as src/store/chats.ts:
 * sync fs, no framework.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { LEDGER_FILES, POSITIONS_FILE, SOURCES_FILE } from "../../config.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { removeLeftoverTemps } from "./atomic-write.ts";
import {
	appendGraphText, graphFileValidated, graphTransaction, inGraphTransaction, markGraphFileValidated, readGraphText, replaceGraphText,
} from "./graph-transaction.ts";
import type {
	GraphChain,
	GraphNode,
	ExtractionRunUsage,
	NotesSource,
	Position,
	ProvenancePoint,
	CoverageEntry,
	SessionCheckpoint,
} from "../core/contracts.ts";
import type { GraphStore } from "../core/ports.ts";

// ─── JSONL primitives ────────────────────────────────────────────────────────

function appendLine<T>(file: string, record: T): void {
	if (!inGraphTransaction()) fs.mkdirSync(path.dirname(file), { recursive: true });
	ensureGraphFormat();
	appendGraphText(file, `${JSON.stringify(record)}\n`);
}

function isRecord(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isString = (v: unknown): v is string => typeof v === "string";

/** Strict shape guards — anything not matching a W4 ledger shape is skipped. */
function readValid<T>(file: string, isValid: (v: unknown) => v is T): T[] {
	assertGraphFormat(); // honest refusal on a newer-stamped data dir
	const raw = readGraphText(file);
	const out: T[] = [];
	let number = 0;
	for (const line of raw?.split("\n") ?? []) {
		number++;
		if (!line.trim()) continue;
		let value: unknown;
		try { value = JSON.parse(line); } catch { /* reported with the row location below */ }
		if (isValid(value)) out.push(value);
		else {
			const message = `Invalid graph ledger record at ${file}:${number}`;
			if (inGraphTransaction()) throw new Error(message);
			console.warn(`${message}. Skipping this row for display.`);
		}
	}
	markGraphFileValidated(file);
	return out;
}

/** Provenance points are (chatId, messageId) pairs — message-granular. */
const isProvenancePoint = (v: unknown): v is ProvenancePoint =>
	isRecord(v) && isString(v.chatId) && isString(v.messageId);


const isGraphNode = (v: unknown): v is GraphNode =>
	isRecord(v) &&
	isString(v.id) &&
	isString(v.name) &&
	isString(v.statement) &&
	Array.isArray(v.aliases) &&
	v.aliases.every(isString) &&
	isString(v.createdAt) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint);

/** A chain line: premises ≥ 1 (a chain IS an argument — bare propositions
 *  ride the node ledger alone), every member a string, conclusion a string.
 *  Endpoint EXISTENCE is the derivation's concern (it drops dangling
 *  chains); the store only shapes. */
const isGraphChain = (v: unknown): v is GraphChain =>
	isRecord(v) &&
	isString(v.id) &&
	Array.isArray(v.premises) &&
	v.premises.length > 0 &&
	v.premises.every(isString) &&
	isString(v.conclusion) &&
	Array.isArray(v.provenance) &&
	v.provenance.every(isProvenancePoint) &&
	isString(v.createdAt);

const isCheckpoint = (v: unknown): v is SessionCheckpoint =>
	isRecord(v) && isString(v.chatId) && isString(v.foldedAt);

const isCoverageEntry = (v: unknown): v is CoverageEntry =>
	isRecord(v) && isString(v.chatId) && isString(v.fp) && typeof v.tokens === "number" && isString(v.foldedAt);

// ─── the port implementation ────────────────────────────────────────────────

export const graphStore: GraphStore = {
	transaction(body) {
		assertGraphFormat();
		return graphTransaction(body);
	},
	appendNode(node: GraphNode): void {
		appendLine(LEDGER_FILES.nodes, node);
	},
	/** Raw node lines in append order. A node id may appear on more than
	 *  one line (a later session's LINK-append: phrasings + provenance); the
	 *  derivation (core/graph.ts getGraph) merges lines by id. */
	readNodes(): GraphNode[] {
		return readValid(LEDGER_FILES.nodes, isGraphNode);
	},

	/** Append one chain ASSERTION; readers merge lines by (premises,
	 *  conclusion). */
	appendChain(assertion: GraphChain): void {
		appendLine(LEDGER_FILES.chains, assertion);
	},
	readChains(): GraphChain[] {
		return readValid(LEDGER_FILES.chains, isGraphChain);
	},

	appendCheckpoint(checkpoint: SessionCheckpoint): void {
		appendLine(LEDGER_FILES.sessions, checkpoint);
	},
	readCheckpoints(): SessionCheckpoint[] {
		return readValid(LEDGER_FILES.sessions, isCheckpoint);
	},

	appendCoverage(entry: CoverageEntry): void {
		appendLine(LEDGER_FILES.coverage, entry);
	},
	readCoverage(): CoverageEntry[] {
		return readValid(LEDGER_FILES.coverage, isCoverageEntry);
	},

	// ── imported-notes bookkeeping (config.SOURCES_FILE — a JSON map) ──

	/** Upsert: keeps the existing record's usage log when re-importing. */
	upsertSource(source: NotesSource): void {
		const all = readSourceMap();
		const prev = all[source.id];
		all[source.id] = prev ? { ...source, extractions: prev.extractions } : source;
		writeSourceMap(all);
	},
	readSources(): NotesSource[] {
		return Object.values(readSourceMap());
	},
	deleteSources(ids: ReadonlySet<string>): number {
		if (ids.size === 0) return 0;
		const all = readSourceMap();
		let removed = 0;
		for (const id of ids) if (Object.hasOwn(all, id)) { delete all[id]; removed++; }
		if (removed === 0) return 0;
		replaceGraphText(SOURCES_FILE, JSON.stringify(all, null, "\t"));
		if (!inGraphTransaction()) removeLeftoverTemps(SOURCES_FILE); // crash leftovers would still hold the deleted sources
		return removed;
	},
	/** Idempotent per startedAt — same discipline as chats.appendExtractionUsage. */
	appendSourceUsage(id: string, entry: ExtractionRunUsage): void {
		const all = readSourceMap();
		const source = all[id];
		if (!source) return; // no such source — nothing to bill against
		source.extractions = source.extractions?.some((r) => r.startedAt === entry.startedAt)
			? source.extractions
			: [...(source.extractions ?? []), entry];
		writeSourceMap(all);
	},

	// ── the layout ledger (config.POSITIONS_FILE — a JSON map) ──
	readPositions(): Record<string, Position> {
		return readPositionMap();
	},
	writePositions(positions: Record<string, Position>): void {
		writePositionMap(positions);
	},

	/** THE DESTRUCTIVE SEAM (wave 6 session deletion): atomic full-content
	 *  replacement per provided ledger (atomic-write.ts: crashes mid-write
	 *  leave the original ledger and orphan .tmp-* files, never torn
	 *  ledger). Empty arrays write an empty file — a purged ledger reads
	 *  as "nothing yet", same as never-emitted. */
	rewriteLedgers(next: {
		nodes?: GraphNode[];
		chains?: GraphChain[];
		coverage?: CoverageEntry[];
		checkpoints?: SessionCheckpoint[];
	}): void {
		graphStore.transaction(() => {
			const files = {
				nodes: [LEDGER_FILES.nodes, graphStore.readNodes],
				chains: [LEDGER_FILES.chains, graphStore.readChains],
				coverage: [LEDGER_FILES.coverage, graphStore.readCoverage],
				checkpoints: [LEDGER_FILES.sessions, graphStore.readCheckpoints],
			} as const;
			ensureGraphFormat();
			for (const [key, records] of Object.entries(next) as [keyof typeof files, unknown[]][]) {
				const [file, read] = files[key];
				if (!graphFileValidated(file)) read();
				const body = records.map(record => JSON.stringify(record) + "\n").join("");
				replaceGraphText(file, body);
			}
		});
	},
};

/** positions.json — { positions, updatedAt }. Read-modify-write, NOT
 *  append-only: the settle is a full-graph computation, so it replaces the
 *  whole map. The updatedAt stamp exists for future live-physics conflict
 *  handling (a browser commit must be able to detect "the graph changed
 *  underneath me"); reads just return the map. */
function readPositionMap(): Record<string, Position> {
	assertGraphFormat();
	const raw = readGraphText(POSITIONS_FILE);
	if (raw === undefined) {
		markGraphFileValidated(POSITIONS_FILE);
		return {};
	}
	const parsed = parseMap(raw, POSITIONS_FILE);
	if (!isRecord(parsed.positions) || !Object.values(parsed.positions).every(isPosition)) throw new Error(`Invalid graph positions at ${POSITIONS_FILE}`);
	markGraphFileValidated(POSITIONS_FILE);
	return parsed.positions as Record<string, Position>;
}

function writePositionMap(positions: Record<string, Position>): void {
	if (!graphFileValidated(POSITIONS_FILE)) readPositionMap();
	if (!inGraphTransaction()) fs.mkdirSync(path.dirname(POSITIONS_FILE), { recursive: true });
	replaceGraphText(POSITIONS_FILE, JSON.stringify({ positions, updatedAt: new Date().toISOString() }, null, "\t"));
}

function parseMap(raw: string, file: string): Record<string, unknown> {
	let value: unknown;
	try { value = JSON.parse(raw); } catch (cause) { throw new Error(`Invalid graph JSON at ${file}`, { cause }); }
	if (!isRecord(value)) throw new Error(`Expected a graph JSON object at ${file}`);
	return value;
}

const isPosition = (v: unknown): v is Position =>
	isRecord(v) && typeof v.x === "number" && Number.isFinite(v.x) && typeof v.y === "number" && Number.isFinite(v.y);

/** sources.json — { id: NotesSource }. Read-modify-write, NOT append-only:
 *  the usage log lives inside the record (like a chat's JSON file). */
function readSourceMap(): Record<string, NotesSource> {
	assertGraphFormat(); // honest refusal on a newer-stamped data dir
	const raw = readGraphText(SOURCES_FILE);
	if (raw === undefined) return {};
	const parsed = parseMap(raw, SOURCES_FILE);
	for (const [id, value] of Object.entries(parsed)) {
		if (!isNotesSource(value) || value.id !== id) throw new Error(`Invalid graph source ${id} at ${SOURCES_FILE}`);
	}
	return parsed as Record<string, NotesSource>;
}

function writeSourceMap(map: Record<string, NotesSource>): void {
	if (!inGraphTransaction()) fs.mkdirSync(path.dirname(SOURCES_FILE), { recursive: true });
	ensureGraphFormat();
	replaceGraphText(SOURCES_FILE, JSON.stringify(map, null, "\t"), true);
}

// ─── one-way purges at adapter load: dead ledgers are exactly the confusion
// the cleanup removes (owner doctrine — nothing reads them, nothing writes
// them, a stale file lying around is a lie). ────────────────────────────────
{
	const graphDir = path.dirname(LEDGER_FILES.nodes);
	for (const legacy of ["edges.jsonl", "events.jsonl"]) {
		// Runtime user records are not assets for instrumentation's build trace.
		const file = path.join(/* turbopackIgnore: true */ graphDir, legacy);
		try {
			if (fs.existsSync(/* turbopackIgnore: true */ file)) {
				assertGraphFormat(); // only known formats declare these files obsolete
				fs.rmSync(file);
				console.info(`[graph-store] purged legacy ledger: ${file}`);
			}
		} catch (err) {
			console.warn(`[graph-store] could not purge legacy ledger ${file}:`, err);
		}
	}
}

function validStage(value: unknown): boolean {
	const tokenFields = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "cacheWrite1hTokens", "reasoningTokens"];
	return isRecord(value) && isString(value.model) && Array.isArray(value.steps) && value.steps.every(step =>
		isRecord(step) && tokenFields.every(key => step[key] === undefined || Number.isFinite(step[key])),
	);
}

function validRun(value: unknown): boolean {
	if (!isRecord(value) || !Number.isFinite(value.startedAt) || !isString(value.at) || !Number.isFinite(value.durationMs)) return false;
	const stats = value.stats;
	if (stats !== undefined && (!isRecord(stats) || !Number.isFinite(stats.nodes) ||
		(stats.chains !== undefined && !Number.isFinite(stats.chains)) ||
		(stats.droppedChains !== undefined && !Number.isFinite(stats.droppedChains)))) return false;
	return isRecord(value.stages) && validStage(value.stages.extractor) && validStage(value.stages.auditor);
}

const isNotesSource = (v: unknown): v is NotesSource =>
	isRecord(v) && isString(v.id) && isString(v.filePath) && isString(v.importedAt) &&
	(v.contentFp === undefined || isString(v.contentFp)) &&
	(v.extractions === undefined || (Array.isArray(v.extractions) && v.extractions.every(validRun)));
