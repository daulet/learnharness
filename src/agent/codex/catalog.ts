import { type Api, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { getBuiltinModels } from "@earendil-works/pi-ai/providers/all";
import { z } from "zod";
import { codexThreadOptions } from "./thread-options.ts";
import { withCodex } from "./client.ts";

const modelPage = z.object({
	data: z.array(z.object({
		model: z.string().min(1), displayName: z.string(), hidden: z.boolean(),
		inputModalities: z.array(z.enum(["text", "image"])),
		supportedReasoningEfforts: z.array(z.object({ reasoningEffort: z.string() })),
	})),
	nextCursor: z.string().nullable(),
});

export async function discoverCodexModels(): Promise<Model<Api>[]> {
	return withCodex(AbortSignal.timeout(20_000), async (client) => {
		const { modelProvider } = await codexThreadOptions(client);
		const models: Model<Api>[] = [];
		const builtin = getBuiltinModels("openai-codex");
		let cursor: string | null = null;
		do {
			const page = modelPage.parse(await client.request("model/list", { modelProvider, cursor, includeHidden: false }));
			for (const row of page.data) {
				if (row.hidden) continue;
				const known = builtin.find(m => m.id === row.model);
				const efforts = row.supportedReasoningEfforts.map(e => e.reasoningEffort);
				const levels: Record<ModelThinkingLevel, string | null> = { off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
				for (const level of Object.keys(levels) as ModelThinkingLevel[]) {
					const wire = level === "off" ? "none" : level === "max" && efforts.includes("ultra") ? "ultra" : level;
					if (efforts.includes(wire)) levels[level] = wire;
				}
				models.push({
					provider: "codex-cli", api: "codex-app-server", baseUrl: "", id: row.model, name: row.displayName,
					input: row.inputModalities, reasoning: efforts.some(e => e !== "none"), thinkingLevelMap: levels,
					contextWindow: known?.contextWindow ?? 0, maxTokens: known?.maxTokens ?? 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				});
			}
			cursor = page.nextCursor;
		} while (cursor);
		return models;
	});
}
