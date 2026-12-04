import assert from "node:assert/strict";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import type { Context, ToolResultMessage } from "@earendil-works/pi-ai";
import { Type } from "typebox";

test("Codex opt-in, CLI authentication errors, model selection and LearnHarness tool continuation", { skip: process.platform === "win32" }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "lh-codex-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const binary = join(dir, "codex");
	copyFileSync(new URL("./fixtures/codex/codex.mjs", import.meta.url), binary);
	chmodSync(binary, 0o755);
	const failure = join(dir, "failure");
	const log = join(dir, "calls");
	const env = { LH_CODEX_MODEL_PROVIDER: "", PATH: dir + delimiter + process.env.PATH, LH_DATA_DIR: dir, LH_AUTH_FILE: join(dir, "auth.json"), LH_CODEX_FIXTURE_ERROR: failure, LH_CODEX_FIXTURE_LOG: log };
	for (const [name, value] of Object.entries(env)) {
		const old = process.env[name];
		process.env[name] = value;
		t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
	}
	writeFileSync(failure, "");
	writeFileSync(log, "");
	const { writeSettings } = await import("../src/store/settings.ts");
	const { refreshConnectionCatalog, modelCatalog, validateChatSettings } = await import("../src/server/model-catalog.ts");
	const { piEngineForSpec } = await import("../src/agent/models.ts");
	const provider = "codex-cli";
	const pin = { provider, id: "test-model" };
	await refreshConnectionCatalog(provider);
	assert.equal(readFileSync(log, "utf8"), "");
	writeSettings({ version: 1, codex: { enabled: true } });
	await refreshConnectionCatalog(provider);
	const model = modelCatalog().models.find(m => m.provider === provider);
	assert.equal(model?.id, pin.id);
	assert.equal(model.cost, null);
	assert.deepEqual(validateChatSettings({ model: pin }), { ok: true });
	const engine = piEngineForSpec(pin);
	const context: Context = { systemPrompt: "Tutor", tools: [{ name: "quiz", description: "Ask a question", parameters: Type.Object({ question: Type.String() }) }],
		messages: [{ role: "user", content: "Start", timestamp: 1 }] };
	const run = () => engine.streamFn(engine.model, normalizeContext(context)).result();
	const asked = await run();
	assert.equal(asked.stopReason, "toolUse", asked.errorMessage);
	const answer: ToolResultMessage = { role: "toolResult", toolName: "quiz", toolCallId: "call", content: [{ type: "text", text: "42" }], isError: false, timestamp: 2 };
	context.messages.push(asked, answer);
	const done = await run();
	assert.equal(done.stopReason, "stop", done.errorMessage);
	assert.deepEqual(done.content, [{ type: "text", text: "Correct!" }]);
	const controller = new AbortController();
	const hanging = engine.streamFn(engine.model, normalizeContext({ ...context, messages: [{ role: "user", content: "wait", timestamp: 3 }] }), { signal: controller.signal });
	for await (const event of hanging) {
		if (event.type === "start") controller.abort();
	}
	assert.equal((await hanging.result()).stopReason, "aborted");
	process.env.LH_CODEX_MODEL_PROVIDER = "openai";
	await refreshConnectionCatalog(provider);
	assert(modelCatalog().models.some(m => m.provider === provider));
	assert.equal((await run()).stopReason, "stop");
	writeFileSync(failure, "Fixture authentication failed");
	const refused = await run();
	assert.equal(refused.stopReason, "error");
	assert.match(refused.errorMessage ?? "", /Codex turn\/start: Fixture authentication failed/);
	assert.equal(readFileSync(log, "utf8").split("turn/start").length - 1, 5);
	await refreshConnectionCatalog(provider);
	assert(!modelCatalog().models.some(m => m.provider === provider));
	assert.equal(validateChatSettings({ model: pin }).ok, false);
	assert(!readFileSync(log, "utf8").includes("account/read"));
});
