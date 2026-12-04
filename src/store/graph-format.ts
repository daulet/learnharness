/**
 * The graph-family FORMAT STAMP (schema-versioning wave, owner 2026-10-10):
 * data/graph/format.json — one sidecar versioning the whole graph dir
 * family (the four JSONL ledgers, sources.json, render-settings.json).
 * JSONL ledgers can't carry inline stamps without per-line bloat, and the
 * JSON files share the family's fate, so the stamp lives beside them.
 * positions.json is rebuildable (owner ruling) and needs no protection.
 *
 * The contract:
 *  - LAZY v1: NO sidecar = v1 (the pre-stamp world stays valid forever);
 *    the first graph-family WRITE creates it. Reads may recover an interrupted commit.
 *  - Honest refusal (owner: refuse-honestly ruling): a sidecar stamped
 *    NEWER than this build (the downgrade scenario — user reverted the
 *    app) makes graph-family reads THROW. Read-modify-write stores must
 *    never rewrite what they don't understand; a ledger store must never
 *    silently skip lines it can't interpret as current-format data.
 *
 * Version constants: contracts/graph.ts CURRENT_GRAPH_FORMAT_VERSION.
 */

import fs from "node:fs";
import path from "node:path";
import { GRAPH_FORMAT_FILE } from "../../config.ts";
import { CURRENT_GRAPH_FORMAT_VERSION } from "../core/contracts/graph.ts";
import { readGraphText, recoverGraphTransaction, replaceGraphText, inGraphTransaction } from "./graph-transaction.ts";

function stampedVersion(): number | null {
	const raw = readGraphText(GRAPH_FORMAT_FILE);
	if (raw === undefined) return null;
	let parsed;
	try { parsed = JSON.parse(raw); } catch (cause) { throw new Error(`Invalid graph format stamp at ${GRAPH_FORMAT_FILE}`, { cause }); }
	if (!Number.isSafeInteger(parsed?.version) || parsed.version < 1) throw new Error(`Invalid graph format version at ${GRAPH_FORMAT_FILE}`);
	if (parsed.version > CURRENT_GRAPH_FORMAT_VERSION) {
		throw new Error(
			`Graph data is stamped with format version ${parsed.version}, but this build understands only ${CURRENT_GRAPH_FORMAT_VERSION}. ` +
				"The app is older than its data — upgrade the app before touching the knowledge map.",
		);
	}
	return parsed.version;
}

/** Validate the current format before replaying a previous writer's commit. */
export function assertGraphFormat(): number | null {
	const current = stampedVersion();
	return recoverGraphTransaction() ? stampedVersion() : current;
}

/** WRITE-SIDE STAMP: creates the sidecar on the first graph-family write
 *  (lazy); afterwards a no-op existence-wise. Callers keep their own mkdir. */
export function ensureGraphFormat(): void {
	if (assertGraphFormat() !== null) return;
	if (!inGraphTransaction()) fs.mkdirSync(path.dirname(GRAPH_FORMAT_FILE), { recursive: true });
	replaceGraphText(GRAPH_FORMAT_FILE, JSON.stringify({ version: CURRENT_GRAPH_FORMAT_VERSION }, null, "\t") + "\n", true);
}
