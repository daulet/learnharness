import { z } from "zod";
import type { CodexClient } from "./client.ts";

export async function codexThreadOptions(client: CodexClient) {
	const { config } = z.object({ config: z.object({
		model_provider: z.string().nullish(),
		model_providers: z.record(z.string(), z.object({ requires_openai_auth: z.boolean().optional() })).nullish(),
		openai_base_url: z.string().nullish(),
		chatgpt_base_url: z.string().nullish(),
		mcp_servers: z.record(z.string(), z.unknown()).nullish(),
	}) }).parse(await client.request("config/read", { includeLayers: false }));
	const override = process.env.LH_CODEX_MODEL_PROVIDER;
	if (override && override !== "openai") throw new Error("LH_CODEX_MODEL_PROVIDER must be openai or unset.");
	if (override && (config.model_providers?.openai ||
		(config.openai_base_url && config.openai_base_url.replace(/\/$/, "") !== "https://api.openai.com/v1") ||
		(config.chatgpt_base_url && config.chatgpt_base_url.replace(/\/$/, "") !== "https://chatgpt.com/backend-api"))) {
		throw new Error("The direct OpenAI route requires the standard OpenAI provider and endpoints.");
	}
	const modelProvider = override || config.model_provider || "openai";
	if (modelProvider !== "openai" && config.model_providers?.[modelProvider]?.requires_openai_auth !== true) {
		throw new Error("The configured Codex provider must support ChatGPT authentication.");
	}
	// A table override merges with inherited MCP entries. Disable each
	// configured server by name so its tools cannot handle lesson requests.
	const servers = Object.fromEntries(Object.keys(config.mcp_servers ?? {}).map(name => [name, { enabled: false }]));
	return { modelProvider, config: { mcp_servers: servers, developer_instructions: "", notify: [] } };
}
