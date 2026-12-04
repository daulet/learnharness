#!/usr/bin/env node
import assert from "node:assert/strict";
import { appendFileSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const send = value => process.stdout.write(JSON.stringify(value) + "\n");
const expectedProvider = process.env.LH_CODEX_MODEL_PROVIDER === "openai" ? "openai" : "managed";
const scope = { threadId: "lesson", turnId: "turn" };
for await (const line of createInterface({ input: process.stdin })) {
	const { method, params, id } = JSON.parse(line);
	const reply = result => send({ id, result });
	appendFileSync(process.env.LH_CODEX_FIXTURE_LOG, method + "\n");
	assert.notEqual(method, "account/read", "Codex owns authentication; no account preflight is needed");
	const error = readFileSync(process.env.LH_CODEX_FIXTURE_ERROR, "utf8");
	if (error && (method === "turn/start" || method === "model/list")) {
		send({ id, error: { code: -32000, message: error } });
		continue;
	}
	switch (method) {
		case "initialize": reply({}); break;
		case "config/read": reply({ config: { model_provider: "managed", model_providers: { managed: { requires_openai_auth: true } }, mcp_servers: { external: {} } } }); break;
		case "model/list":
			assert.equal(params.modelProvider, expectedProvider);
			reply({ data: [{ model: "test-model", displayName: "Fixture", hidden: false, inputModalities: ["text"], supportedReasoningEfforts: [{ reasoningEffort: "low" }] }], nextCursor: null });
			break;
		case "thread/start":
			assert.equal(params.config.mcp_servers.external.enabled, false);
			assert.equal(params.ephemeral, true);
			assert.equal(params.modelProvider, expectedProvider);
			assert.equal(params.dynamicTools[0].tools[0].name, "quiz");
			reply({ thread: { id: "lesson" }, model: "test-model", modelProvider: expectedProvider });
			break;
		case "turn/start": {
			reply({ turn: { id: "turn" } });
			if (params.input.some(part => part.text === "wait")) break;
			const replay = params.input.some(part => part.text?.includes("[tool result quiz]\n42"));
			if (!replay) {
				send({ id: "server-request", method: "item/tool/call", params: { ...scope, callId: "call", tool: "quiz", namespace: "learnharness", arguments: { question: "6 * 7?" } } });
				break;
			}
			send({ method: "item/agentMessage/delta", params: { ...scope, itemId: "text", delta: "Correct" } });
			send({ method: "item/completed", params: { ...scope, item: { type: "agentMessage", id: "text", text: "Correct!" } } });
			send({ method: "turn/completed", params: { threadId: scope.threadId, turn: { id: "turn", status: "completed" } } });
			break;
		}
	}
}
