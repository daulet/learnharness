import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { after, test } from "node:test";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "lh-read-cost-"));
process.env.LH_DATA_DIR = directory;
process.env.LH_AUTH_FILE = path.join(directory, "auth.json");
after(() => fs.rmSync(directory, { recursive: true, force: true }));
const { chatStore, ChatStorageError } = await import("../src/store/chats.ts");
const { graphStore } = await import("../src/store/graph.ts");
const { graphView } = await import("../src/server/graph.ts");
const { readGraphSnapshot } = await import("../src/server/graph-snapshot.ts");
const { stores } = await import("../src/server/stores.ts");
const { LEDGER_FILES } = await import("../config.ts");

test("warm sidebar and graph reads reuse unchanged history and geometry, while external replacements remain visible", t => {
	const chat = chatStore.createChat("First title");
	const chatFile = path.join(directory, "chats", chat.id + ".json");
	for (let i = 0; i < 3; i++) graphStore.appendNode({
		id: "node_" + i, name: "Topic " + i, statement: "Some claim", aliases: [], createdAt: chat.createdAt,
		provenance: [{ chatId: chat.id, messageId: "m" + i }],
	});
	const reads: string[] = [];
	const original = fs.readFileSync;
	t.mock.method(fs, "readFileSync", (file: Parameters<typeof fs.readFileSync>[0], options: Parameters<typeof fs.readFileSync>[1]) => {
		if (typeof file === "string") reads.push(file);
		return original(file, options);
	});
	syncBuiltinESMExports();
	t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

	assert.equal(chatStore.listChats()[0]?.title, "First title");
	const first = graphView();
	assert.equal(first.sessions[chat.id], "First title");
	first.nodes[0]!.name = "Changed by caller";
	reads.length = 0;
	assert.equal(chatStore.listChats()[0]?.title, "First title");
	const warm = graphView();
	assert.equal(warm.nodes[0]!.name, "Topic 0");
	assert.equal(warm.sessions[chat.id], "First title");
	assert.deepEqual(reads.filter(file => [chatFile, LEDGER_FILES.nodes, LEDGER_FILES.chains].includes(file)), []);

	// Atomic rename can preserve the file's length and timestamps.
	const replacement = chatFile + ".stage";
	fs.writeFileSync(replacement, original(chatFile, "utf8").replace("First title", "Other title"));
	const stat = fs.statSync(chatFile);
	fs.utimesSync(replacement, stat.atime, stat.mtime);
	fs.renameSync(replacement, chatFile);
	assert.equal(graphView().sessions[chat.id], "Other title");
	assert.equal(chatStore.listChats()[0]?.title, "Other title");
	fs.writeFileSync(LEDGER_FILES.nodes, original(LEDGER_FILES.nodes, "utf8").replace("Topic 0", "Renamed"));
	graphStore.writePositions({ node_0: { x: 30, y: 40 } });
	assert.equal(graphView().nodes[0]!.name, "Renamed");
	assert.deepEqual(graphView().positions?.node_0, { x: 30, y: 40 });
	fs.unlinkSync(chatFile);
	assert.deepEqual(chatStore.listChats(), []);
	assert.equal(graphView().sessions[chat.id], undefined);
});

test("a warm geometry cache uses each caller's current notes labels", () => {
	const id = "src_fixture";
	const importedAt = "2026-12-01";
	graphStore.upsertSource({ id, filePath: "/tmp/Original notes.pdf", importedAt });
	for (let i = 0; i < 3; i++) graphStore.appendNode({
		id: "file_node_" + i, name: "Notes", statement: "From a file", aliases: [], createdAt: importedAt,
		provenance: [{ chatId: id, messageId: "m" + i }],
	});
	stores.sourceOrganizationStore.write({ version: 1, folders: [], placements: { [id]: { folderId: null, name: "Display name" } } });
	assert.equal(graphView().clusters.find(cluster => cluster.id === id)?.label, "Display name");
	assert.equal(readGraphSnapshot().clusters.find(cluster => cluster.id === id)?.label, "Original notes");
	assert.equal(graphView().fileSources[id], "/tmp/Original notes.pdf");
});

test("a warm session summary never masks damaged or unsupported bytes", () => {
	const chat = chatStore.createChat("Cached");
	const file = path.join(directory, "chats", chat.id + ".json");
	graphStore.appendNode({ id: "node_damaged", name: "Topic", statement: "Claim", aliases: [], createdAt: chat.createdAt,
		provenance: [{ chatId: chat.id, messageId: "m" }] });
	assert.equal(graphView().sessions[chat.id], "Cached");
	const raw = fs.readFileSync(file);
	for (const invalid of [
		Buffer.concat([raw.subarray(0, -1), Buffer.from([0xff, 0x7d])]),
		Buffer.from(JSON.stringify({ ...chat, messages: [{}] })),
		Buffer.from(JSON.stringify({ ...chat, id: "a_different_file" })),
		Buffer.from(JSON.stringify({ ...chat, turns: {} })),
	]) {
		fs.writeFileSync(file, invalid);
		assert.throws(() => chatStore.getChat(chat.id), ChatStorageError);
		assert.throws(() => chatStore.deleteChat(chat.id), ChatStorageError);
		assert.throws(() => chatStore.renameChat(chat.id, "Overwrite"), ChatStorageError);
		const unavailable: string[] = [];
		assert.ok(!chatStore.listChats(id => unavailable.push(id)).some(s => s.id === chat.id));
		assert.deepEqual(unavailable, [chat.id]);
		const graph = graphView();
		assert.ok(graph.nodes.some(node => node.id === "node_damaged"));
		assert.equal(graph.sessions[chat.id], undefined);
		assert.deepEqual(fs.readFileSync(file), invalid);
	}
	fs.writeFileSync(file, JSON.stringify({ version: 99 }));
	const unavailable: string[] = [];
	chatStore.listChats(id => unavailable.push(id));
	assert.deepEqual(unavailable, [chat.id]);
	assert.equal(chatStore.getChat(chat.id), null);
	fs.writeFileSync(file, raw);
	assert.equal(graphView().sessions[chat.id], "Cached");
});
