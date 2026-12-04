import { createAssistantMessageEventStream, createProvider, type Api, type AssistantMessage, type Model, type SimpleStreamOptions, type StreamFunction, type ToolCall } from "@earendil-works/pi-ai";
import { z } from "zod";
import { toClaudeInput } from "../claude-code/transcript.ts";
import { withCodex, type Packet } from "./client.ts";
import { codexThreadOptions } from "./thread-options.ts";

const scope = z.object({ threadId: z.string(), turnId: z.string().optional() });
const toolRequest = z.object({
	namespace: z.literal("learnharness"), tool: z.string(), callId: z.string().min(1),
	arguments: z.record(z.string(), z.json()),
});
const usage = z.object({
	inputTokens: z.number(), cachedInputTokens: z.number(), outputTokens: z.number(),
	reasoningOutputTokens: z.number(), totalTokens: z.number(),
});

const streamCodex: StreamFunction<Api, SimpleStreamOptions> = (model, context, options) => {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant", api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(),
		content: [], stopReason: "pending",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
	};
	async function run() {
		const { systemPrompt, tools, userContent } = toClaudeInput(context.messages);
		const result = await withCodex(options?.signal, async (client, cwd) => {
			const threadOptions = await codexThreadOptions(client);
			const started = await client.request("thread/start", {
				...threadOptions, model: model.id, cwd, ephemeral: true, sandbox: "read-only", approvalPolicy: "never",
				allowProviderModelFallback: false, environments: [], baseInstructions: systemPrompt,
				dynamicTools: tools.length ? [{ type: "namespace", name: "learnharness", description: "LearnHarness tools",
					tools: tools.map(t => ({ type: "function", name: t.name, description: t.description, inputSchema: t.parameters, deferLoading: false })) }] : [],
			});
			const thread = z.object({ model: z.literal(model.id), modelProvider: z.literal(threadOptions.modelProvider), thread: z.object({ id: z.string() }) }).parse(started);
			const queued: Packet[] = [];
			const reply = await client.request("turn/start", {
				threadId: thread.thread.id,
				input: userContent.map(block => block.type === "text" ? { type: "text", text: block.text, text_elements: [] }
					: { type: "image", url: `data:${block.source.media_type};base64,${block.source.data}` }),
				effort: model.thinkingLevelMap?.[options?.reasoning ?? "off"] ?? undefined,
			}, packet => queued.push(packet));
			const { turn } = z.object({ turn: z.object({ id: z.string() }) }).parse(reply);
			stream.push({ type: "start", partial: message });
			const texts = new Map<string, number>();
			function append(id: string, delta: string) {
				let index = texts.get(id);
				if (index === undefined) {
					index = message.content.push({ type: "text", text: "" }) - 1;
					texts.set(id, index);
					stream.push({ type: "text_start", contentIndex: index, partial: message });
				}
				const block = message.content[index];
				if (block?.type !== "text") throw new Error("Invalid Codex message item.");
				block.text += delta;
				if (delta) stream.push({ type: "text_delta", contentIndex: index, delta, partial: message });
				return { block, index };
			}
			for (;;) {
				const packet = queued.shift() ?? await client.read();
				if (!packet.method) continue;
				const target = scope.safeParse(packet.params);
				if (packet.id !== undefined && packet.method !== "item/tool/call") throw new Error(`Codex requested an unsupported action: ${packet.method}`);
				if (!target.success || target.data.threadId !== thread.thread.id || (target.data.turnId && target.data.turnId !== turn.id)) continue;
				switch (packet.method) {
					case "item/agentMessage/delta": {
						const p = z.object({ itemId: z.string(), delta: z.string() }).parse(packet.params);
						append(p.itemId, p.delta);
						break;
					}
					case "item/completed": {
						const { item } = z.object({ item: z.object({ type: z.string(), id: z.string(), text: z.string().optional() }) }).parse(packet.params);
						if (item.type !== "agentMessage" || item.text === undefined) break;
						const { block, index } = append(item.id, "");
						if (item.text.startsWith(block.text)) append(item.id, item.text.slice(block.text.length));
						block.text = item.text;
						stream.push({ type: "text_end", contentIndex: index, content: block.text, partial: message });
						break;
					}
					case "item/tool/call": {
						const call = toolRequest.parse(packet.params);
						if (packet.id === undefined || target.data.turnId !== turn.id || !tools.some(t => t.name === call.tool)) throw new Error("Codex requested an undeclared LearnHarness tool.");
						const toolCall: ToolCall = { type: "toolCall", id: call.callId, name: call.tool, arguments: call.arguments };
						const contentIndex = message.content.push(toolCall) - 1;
						stream.push({ type: "toolcall_start", contentIndex, partial: message });
						stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
						// Transfer control to the Pi agent loop. Its next request replays
						// the saved tool result, including a learner's delayed answer.
						return "toolUse" as const;
					}
					case "thread/tokenUsage/updated": {
						const { tokenUsage: { total } } = z.object({ tokenUsage: z.object({ total: usage }) }).parse(packet.params);
						Object.assign(message.usage, { input: total.inputTokens - total.cachedInputTokens, cacheRead: total.cachedInputTokens,
							output: total.outputTokens, reasoning: total.reasoningOutputTokens, totalTokens: total.totalTokens });
						break;
					}
					case "turn/completed": {
						const { turn: completed } = z.object({ turn: z.object({ id: z.string(), status: z.string(), error: z.object({ message: z.string() }).nullish() }) }).parse(packet.params);
						if (completed.id !== turn.id) break;
						if (completed.status !== "completed") throw new Error(completed.error?.message ?? `Codex turn ${completed.status}.`);
						return "stop" as const;
					}
				}
			}
		});
		message.stopReason = result;
		stream.push({ type: "done", reason: result, message });
	}
	void run().catch((error: unknown) => {
		const reason = options?.signal?.aborted ? "aborted" : "error";
		message.stopReason = reason;
		message.errorMessage = error instanceof Error ? error.message : "Codex request failed.";
		stream.push({ type: "error", reason, error: message });
	}).finally(() => stream.end());
	return stream;
};

export function createCodexProvider(getModels: () => Model<Api>[]) {
	const provider = createProvider({
		id: "codex-cli", name: "Codex", models: [],
		auth: { apiKey: { name: "Codex CLI", resolve: async () => ({ auth: {}, source: "Codex CLI" }) } },
		api: { stream: streamCodex, streamSimple: streamCodex },
	});
	return { ...provider, getModels, getAllModels: getModels };
}
