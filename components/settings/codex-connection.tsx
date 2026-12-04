"use client";
import { useModelCatalog } from "@/components/model-catalog";
import { Button } from "@/components/ui/button";
import { Toggle } from "./controls";
import { useCliSetting } from "./use-cli-setting";

function CodexStatus() {
	const { catalog, failed, refresh } = useModelCatalog();
	const provider = catalog?.providers.find(p => p.id === "codex-cli");
	const message = failed ? "Could not read the model catalog." : provider?.statusMessage ??
		(provider?.keyPresent ? "Connected with ChatGPT" : "Checking Codex login and models…");
	return <div className="flex items-center gap-3">
		<span role="status" className="text-xs text-muted-foreground">{message}</span>
		<Button type="button" size="xs" variant="outline" onClick={refresh}>Check again</Button>
	</div>;
}

export function CodexConnection() {
	const { enabled, loaded, saving, error, save } = useCliSetting("codex");
	return <div className="space-y-2">
		<div className="flex items-center gap-3">
			<span className="font-prose text-(length:--lh-prose-size) text-foreground">Codex</span>
			<Toggle label="Codex" checked={enabled} disabled={!loaded || saving} onChange={next => void save(next)} />
		</div>
		{error && <p role="alert" className="text-xs text-error">{error}</p>}
		{enabled && <>
			<CodexStatus />
			<p className="text-xs text-muted-foreground">Run <code>codex login</code> with ChatGPT on the machine running LearnHarness, then choose a Codex model in Settings → Models. By default, Codex uses its configured model provider, including a workspace-managed gateway.</p>
		</>}
	</div>;
}
