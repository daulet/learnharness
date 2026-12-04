import "./helpers/isolated-learning-data.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { RENDER_SETTINGS_FILE } from "../config.ts";
import { GET, PUT } from "../app/api/graph/render-settings/route.ts";
import { sanitizeRenderSettings } from "../src/core/render-settings.ts";

const put = (body: unknown) => PUT(new Request("http://localhost/api/graph/render-settings", {
	method: "PUT", body: JSON.stringify(body),
}));
test.before(() => fs.mkdirSync(path.dirname(RENDER_SETTINGS_FILE), { recursive: true }));
test.afterEach(() => fs.rmSync(RENDER_SETTINGS_FILE, { recursive: true, force: true }));

test("render settings distinguish first boot from a valid legacy object", async () => {
	assert.equal(await (await GET()).json(), null);
	const legacy = { clusterLabels: false, nodeSize: 999, unknownLegacyField: true };
	fs.writeFileSync(RENDER_SETTINGS_FILE, JSON.stringify(legacy));
	assert.deepEqual(await (await GET()).json(), sanitizeRenderSettings(legacy));
	const changed = await put({ sizeUnits: "world", nodeSize: 3 });
	assert.equal(changed.status, 200);
	assert.equal((await changed.json()).nodeSize, 3);
});

test("render settings GET and PUT report damage and preserve the original bytes", async () => {
	for (const bytes of [Buffer.from('{"partial":'), Buffer.from("null"), Buffer.from("[]"), Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d])]) {
		fs.writeFileSync(RENDER_SETTINGS_FILE, bytes);
		assert.equal((await GET()).status, 500);
		assert.equal((await put({})).status, 500);
		assert.deepEqual(fs.readFileSync(RENDER_SETTINGS_FILE), bytes);
	}
});

test("a render-settings I/O failure is reported on both read and save", async () => {
	fs.mkdirSync(RENDER_SETTINGS_FILE);
	assert.equal((await GET()).status, 500);
	assert.equal((await put({})).status, 500);
	assert.ok(fs.statSync(RENDER_SETTINGS_FILE).isDirectory());
});
