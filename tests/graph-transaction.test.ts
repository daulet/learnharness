import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, it } from "node:test";

const data = fs.mkdtempSync(path.join(os.tmpdir(), "lh-graph-transaction-"));
process.env.LH_DATA_DIR = data;
const { GRAPH_FORMAT_FILE, PATHS, LEDGER_FILES, POSITIONS_FILE, SOURCES_FILE } = await import("../config.ts");
const { GraphCommitPendingError } = await import("../src/core/ports.ts");
const { graphStore: store } = await import("../src/store/graph.ts");
const { deleteNodeTraces } = await import("../src/core/graph-deletion.ts");
const journal = path.join(PATHS.graph, ".graph-transaction.json");
beforeEach(() => {
	fs.rmSync(PATHS.graph, { recursive: true, force: true });
	fs.mkdirSync(PATHS.graph);
});
after(() => fs.rmSync(data, { recursive: true, force: true }));

// Kill the writer inside the real fs calls, including partway through the
// first UTF-8 append. The surviving process only uses normal store reads.
function interrupt(when: string, operation: string): void {
	const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `
		import fs from "node:fs";
		import path from "node:path";
		import { graphStore as store } from "./src/store/graph.ts";
		import { deleteNodeTraces } from "./src/core/graph-deletion.ts";
		const stop = () => process.kill(process.pid, "SIGKILL");
		const when = process.argv[1];
		const rename = fs.renameSync;
		fs.renameSync = (from, to) => {
			const name = path.basename(to);
			if (name === ".graph-transaction.json" && when === "before publish") stop();
			rename(from, to);
			if (name === when) stop();
		};
		const write = fs.writeSync;
		fs.writeSync = (fd, bytes, offset, length, position) => {
			if (when === "partial append" && Number.isInteger(position)) {
				write(fd, bytes, offset, Math.ceil(length / 2), position);
				stop();
			}
			return write(fd, bytes, offset, length, position);
		};
		const unlink = fs.unlinkSync;
		fs.unlinkSync = file => {
			if (when === "before cleanup" && path.basename(file) === ".graph-transaction.json") stop();
			unlink(file);
		};
		${operation}
	`, when], { encoding: "utf8" });
	assert.equal(child.signal, "SIGKILL", child.stderr);
}

const node = { id: "n_a", name: "α", statement: "β", aliases: [], provenance: [], createdAt: "now" };
const chain = { id: "arg_x", premises: ["n_a"], conclusion: "n_b", provenance: [], createdAt: "now" };
const coverage = { chatId: "chat_a", fp: "m1", tokens: 7, foldedAt: "now" };
const checkpoint = { chatId: "src_a", foldedAt: "now" };
const positions = { n_a: { x: 12, y: -7 } };
const append = `store.transaction(() => {
	store.appendNode(${JSON.stringify(node)});
	store.appendChain(${JSON.stringify(chain)});
	store.appendCoverage(${JSON.stringify(coverage)});
	store.appendCheckpoint(${JSON.stringify(checkpoint)});
	store.writePositions(${JSON.stringify(positions)});
});`;

for (const when of ["before publish", ".graph-transaction.json", "partial append", "positions.json", "before cleanup"]) {
	it(`recovers the complete graph after interruption at ${when}`, () => {
		store.appendNode({ ...node, id: "n_b" });
		interrupt(when, append);
		const committed = when !== "before publish";
		for (let read = 0; read < 2; read++) {
			assert.deepEqual(store.readCheckpoints(), committed ? [checkpoint] : []);
			assert.deepEqual(store.readNodes().map(n => n.id), committed ? ["n_b", "n_a"] : ["n_b"]);
			assert.deepEqual(store.readChains(), committed ? [chain] : []);
			assert.deepEqual(store.readCoverage(), committed ? [coverage] : []);
			assert.deepEqual(store.readPositions(), committed ? positions : {});
			assert.equal(fs.existsSync(journal), false);
		}
	});
}

it("finishes a deletion after the nodes rewrite lands, with its chain and both positions pruned", () => {
	store.appendNode(node);
	store.appendNode({ ...node, id: "n_b" });
	store.appendChain(chain);
	store.writePositions({ ...positions, arg_x: { x: 1, y: 1 }, n_b: { x: 2, y: 2 } });
	interrupt("nodes.jsonl", 'deleteNodeTraces(store, "n_a")');
	assert.deepEqual(store.readPositions(), { n_b: { x: 2, y: 2 } });
	assert.deepEqual(store.readChains(), []);
	assert.deepEqual(store.readNodes().map(n => n.id), ["n_b"]);
	assert.equal(deleteNodeTraces(store, "n_a"), null);
});

it("keeps the journal available and refuses reads while a committed target is inaccessible", t => {
	interrupt(".graph-transaction.json", append);
	const rename = fs.renameSync;
	const blocked = t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof fs.renameSync>) => {
		if (to === POSITIONS_FILE) throw Object.assign(new Error("held positions"), { code: "EACCES" });
		rename(from, to);
	});
	assert.throws(() => store.readNodes(), { code: "EACCES" });
	assert.equal(fs.existsSync(journal), true);
	blocked.mock.restore();
	assert.deepEqual(store.readNodes(), [node]);
	assert.deepEqual(store.readPositions(), positions);
});

it("acknowledges only a published graph change and surfaces a materialization failure to the caller", t => {
	const rename = fs.renameSync;
	let denied = journal;
	t.mock.method(fs, "renameSync", (...[from, to]: Parameters<typeof fs.renameSync>) => {
		if (to === denied) throw Object.assign(new Error("synthetic disk error"), { code: "EACCES" });
		rename(from, to);
	});
	const commit = () => store.transaction(() => {
		store.appendNode(node);
		store.writePositions(positions);
		return 1;
	});
	assert.throws(commit, { code: "EACCES" });
	assert.equal(fs.existsSync(journal), false);
	assert.deepEqual(store.readNodes(), []);
	denied = POSITIONS_FILE;
	assert.throws(commit, error => error instanceof GraphCommitPendingError && error.committed === 1);
	assert.equal(fs.existsSync(journal), true);
	assert.throws(() => store.readNodes(), { code: "EACCES" });
	denied = "";
	assert.deepEqual(store.readNodes(), [node]);
	assert.deepEqual(store.readPositions(), positions);
});

it("reports an already published commit if directory sync fails before any target is applied", { skip: process.platform === "win32" }, t => {
	const sync = fs.fsyncSync;
	const fault = t.mock.method(fs, "fsyncSync", (fd: number) => {
		if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("directory sync"), { code: "EIO" });
		sync(fd);
	});
	const commit = () => store.transaction(() => { store.appendNode(node); return 1; });
	assert.throws(commit, error => error instanceof GraphCommitPendingError && error.committed === 1);
	assert.equal(fs.existsSync(journal), true);
	assert.equal(fs.existsSync(LEDGER_FILES.nodes), false);
	fault.mock.restore();
	assert.deepEqual(store.readNodes(), [node]);
});

it("preserves dangling graph symlinks instead of replacing their contents", t => {
	try { fs.symlinkSync("missing-source-map", SOURCES_FILE); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "EPERM") { t.skip("symlink creation unavailable"); return; }
		throw error;
	}
	assert.throws(() => store.upsertSource({ id: "new", filePath: "file", importedAt: "now" }), { code: "ENOENT" });
	assert.equal(fs.readlinkSync(SOURCES_FILE), "missing-source-map");
});

it("refuses corrupt graph inputs and preserves their bytes", () => {
	fs.writeFileSync(SOURCES_FILE, '{"bad":{}}');
	assert.throws(() => store.upsertSource({ id: "new", filePath: "file", importedAt: "now" }), /Invalid graph source/);
	assert.equal(fs.readFileSync(SOURCES_FILE, "utf8"), '{"bad":{}}');
	fs.writeFileSync(POSITIONS_FILE, '{"positions":{"bad":{"x":1}}}');
	assert.throws(() => store.writePositions({}), /Invalid graph positions/);
	store.appendNode(node);
	fs.appendFileSync(LEDGER_FILES.nodes, "{}\n");
	const original = fs.readFileSync(LEDGER_FILES.nodes);
	assert.throws(() => deleteNodeTraces(store, node.id), /nodes.jsonl:2/);
	assert.throws(() => store.rewriteLedgers({ nodes: [] }), /nodes.jsonl:2/);
	assert.deepEqual(fs.readFileSync(LEDGER_FILES.nodes), original);
	assert.equal(fs.existsSync(journal), false);
});

it("leaves unknown-format ledgers untouched when the adapter loads", () => {
	const legacy = path.join(PATHS.graph, "edges.jsonl");
	fs.writeFileSync(legacy, "future content");
	fs.writeFileSync(GRAPH_FORMAT_FILE, '{"version":99}');
	const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", 'import "./src/store/graph.ts";'], { encoding: "utf8" });
	assert.equal(child.status, 0, child.stderr);
	assert.equal(fs.readFileSync(legacy, "utf8"), "future content");
});

it("propagates graph I/O errors and refuses malformed or unsupported stamps on write", t => {
	const read = fs.readFileSync;
	const denied = t.mock.method(fs, "readFileSync", (...[file, ...args]: Parameters<typeof fs.readFileSync>) => {
		if (file === LEDGER_FILES.coverage) throw Object.assign(new Error("denied"), { code: "EACCES" });
		return Reflect.apply(read, fs, [file, ...args]);
	});
	assert.throws(() => store.readCoverage(), { code: "EACCES" });
	denied.mock.restore();
	for (const raw of ["{", "null", "{}", '{"version":0}', '{"version":99}']) {
		fs.writeFileSync(GRAPH_FORMAT_FILE, raw);
		assert.throws(() => store.appendNode(node), /graph format|format version/i);
		assert.equal(fs.readFileSync(GRAPH_FORMAT_FILE, "utf8"), raw);
		assert.equal(fs.existsSync(LEDGER_FILES.nodes), false);
	}
});
