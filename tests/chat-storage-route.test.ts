import "./helpers/isolated-learning-data.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PATHS } from "../config.ts";
import { GET as list } from "../app/api/chats/route.ts";
import { GET, PUT, DELETE } from "../app/api/chats/[id]/route.ts";
import { deleteFolderWithSessions, deleteSources, stores } from "../src/server/index.ts";

test("a damaged session is reported and keeps its file, graph contributions and folder", async () => {
	const healthy = stores.chatStore.createChat("Healthy session");
	const damaged = stores.chatStore.createChat("Damaged session");
	const file = path.join(PATHS.chats, `${damaged.id}.json`);
	fs.writeFileSync(file, "{truncated");
	const response = await list();
	assert.equal(response.status, 200);
	const body = await response.json();
	assert.deepEqual(body.chats.map((chat: { id: string }) => chat.id), [healthy.id]);
	assert.deepEqual(body.unreadable, [damaged.id]);

	const req = new Request(`http://localhost/api/chats/${damaged.id}?mode=delete-nodes`);
	const ctx = { params: Promise.resolve({ id: damaged.id }) };
	assert.equal((await GET(req, ctx)).status, 500);
	assert.equal((await PUT(new Request(req.url, { method: "PUT", body: JSON.stringify({ title: "Rename" }) }), ctx)).status, 500);
	assert.equal((await DELETE(req, ctx)).status, 500);
	assert.equal((await GET(req, { params: Promise.resolve({ id: "missing" }) })).status, 404);

	stores.graphStore.appendCoverage({ chatId: damaged.id, fp: "m", tokens: 1, foldedAt: "now" });
	stores.sourceOrganizationStore.write({ version: 1, folders: [{ id: "f", name: "Folder", parentId: null, createdAt: "now" }],
		placements: { [damaged.id]: { folderId: "f" } } });
	assert.throws(() => deleteSources({ sourceIds: [damaged.id], folderIds: [], deleteSessions: true }), /Could not read session/);
	await assert.rejects(deleteFolderWithSessions("f", "delete-nodes",
		{ parentId: null, folderIds: ["f"], chatIds: [damaged.id], noteIds: [] }), /Could not read session/);
	assert.equal(stores.graphStore.readCoverage()[0]?.chatId, damaged.id);
	assert.equal(stores.sourceOrganizationStore.read().placements[damaged.id]?.folderId, "f");
	assert.equal(fs.readFileSync(file, "utf8"), "{truncated");
});

test("a directory read error returns a failure and a missing directory returns an empty list", async (t) => {
	fs.mkdirSync(path.dirname(PATHS.chats), { recursive: true });
	const saved = `${PATHS.chats}-saved`;
	if (fs.existsSync(PATHS.chats)) fs.renameSync(PATHS.chats, saved);
	t.after(() => {
		fs.rmSync(PATHS.chats, { recursive: true, force: true });
		if (fs.existsSync(saved)) fs.renameSync(saved, PATHS.chats);
	});
	fs.writeFileSync(PATHS.chats, "blocked directory");
	const failed = await list();
	assert.equal(failed.status, 500);
	assert.deepEqual(await failed.json(), { error: "Could not read the sessions directory." });
	fs.unlinkSync(PATHS.chats);
	assert.deepEqual(await (await list()).json(), { chats: [] });
});
