import { LEDGER_FILES } from "../../config.ts";
import { graphSnapshot, graphStructure } from "../core/graph.ts";
import { fileVersion } from "../store/file-version.ts";
import { assertGraphFormat } from "../store/graph-format.ts";
import { inGraphTransaction } from "../store/graph-transaction.ts";
import { stores } from "./stores.ts";

let cached: { nodes?: string; chains?: string; structure: ReturnType<typeof graphStructure> } | undefined;

export function readGraphSnapshot(names: Readonly<Record<string, string>> = {}) {
	// Staged writes are visible only inside their transaction. Cache published files only.
	if (inGraphTransaction()) return graphSnapshot(stores, names);
	assertGraphFormat();
	const nodes = fileVersion(LEDGER_FILES.nodes);
	const chains = fileVersion(LEDGER_FILES.chains);
	if (!cached || cached.nodes !== nodes || cached.chains !== chains) {
		cached = { nodes, chains, structure: graphStructure(stores.graphStore) };
	}
	// Plugins receive mutable records; a caller must never change the next snapshot.
	return graphSnapshot(stores, names, structuredClone(cached.structure));
}
