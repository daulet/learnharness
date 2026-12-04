import type { Api, Model } from "@earendil-works/pi-ai";
import { discoverCodexModels } from "../agent/codex/catalog.ts";
import { readSettings } from "../store/settings.ts";

// Next route modules share one published snapshot. Account type is checked
// again in the child that performs inference.
const key = Symbol.for("learnharness.codex.catalog");
type Catalog = { models: Model<Api>[]; error?: string; pending?: Promise<void> };
const shared = globalThis as typeof globalThis & { [key]?: Catalog };
const catalog = shared[key] ??= { models: [] };

export const codexEnabled = () => readSettings()?.codex?.enabled === true;
export const codexModels = () => codexEnabled() ? catalog.models : [];
export function codexStatus(): string | undefined {
	if (!codexEnabled()) return undefined;
	if (catalog.error) return catalog.error;
	if (catalog.models.length && process.env.LH_CODEX_MODEL_PROVIDER === "openai") return "Connected with ChatGPT · Direct OpenAI";
}

export function refreshCodexCatalog(): Promise<void> {
	if (!codexEnabled()) {
		catalog.models = [];
		return Promise.resolve();
	}
	return catalog.pending ??= discoverCodexModels().then(models => {
		catalog.models = models;
		catalog.error = models.length ? undefined : "Codex reported no available models.";
	}, (err: unknown) => {
		catalog.models = [];
		catalog.error = err instanceof Error && /^(Install the Codex CLI|Sign in to Codex with ChatGPT|The configured Codex provider must)/.test(err.message)
			? err.message : "Could not list Codex models. Check your CLI installation and ChatGPT login, then try again.";
	}).finally(() => { catalog.pending = undefined; });
}
