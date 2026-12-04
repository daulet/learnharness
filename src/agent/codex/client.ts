import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import metadata from "../../../package.json" with { type: "json" };
import { externalCliEnv } from "../../core/auth-env.ts";

function executable(): string {
	const name = process.platform === "win32" ? "codex.exe" : "codex";
	const dirs = [...(process.env.PATH ?? "").split(delimiter), join(homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
	for (const dir of dirs.filter(isAbsolute)) {
		const file = join(dir, name);
		try {
			accessSync(file, constants.X_OK);
			if (statSync(file).isFile()) return file;
		} catch { /* Try the next installation directory. */ }
	}
	throw new Error("Install the Codex CLI on the machine running LearnHarness.");
}

const packetSchema = z.object({
	id: z.union([z.number(), z.string()]).optional(),
	method: z.string().optional(),
	params: z.unknown().optional(),
	result: z.unknown().optional(),
	error: z.object({ message: z.string() }).optional(),
});
export type Packet = z.infer<typeof packetSchema>;

export async function withCodex<T>(signal: AbortSignal | undefined, run: (client: CodexClient, cwd: string) => Promise<T>): Promise<T> {
	signal?.throwIfAborted();
	const binary = executable();
	const cwd = await mkdtemp(join(tmpdir(), "learnharness-codex-"));
	try {
		const env = externalCliEnv();
		delete env.OPENAI_API_KEY;
		delete env.CODEX_API_KEY;
		delete env.OPENAI_BASE_URL;
		delete env.CODEX_ACCESS_TOKEN;
		const args = ["app-server", "--listen", "stdio://", "-c", 'web_search="disabled"', "-c", "project_doc_max_bytes=0"];
		for (const feature of ["shell_tool", "unified_exec", "hooks", "apps", "plugins", "multi_agent", "multi_agent_v2", "memories", "code_mode", "computer_use", "skill_search", "tool_suggest"]) {
			args.push("--disable", feature);
		}
		const child = spawn(binary, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "ignore"] });
		const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
		let failure: Error | undefined;
		const stop = () => { child.kill("SIGKILL"); };
		const fail = (error: Error) => { failure = error; stop(); lines.close(); };
		child.on("error", fail);
		child.stdin.on("error", fail);
		const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
		const iterator = lines[Symbol.asyncIterator]();
		let nextId = 0;
		const send = (data: object) => child.stdin.write(JSON.stringify(data) + "\n");
		const read = async (): Promise<Packet> => {
			const line = await iterator.next();
			signal?.throwIfAborted();
			if (failure) throw failure;
			if (line.done) throw new Error("Codex app-server closed the connection. Check the CLI installation and login.");
			return packetSchema.parse(JSON.parse(line.value));
		};
		const client: CodexClient = {
			read,
			async request(method, params, onEvent) {
				const id = ++nextId;
				const timer = setTimeout(() => fail(new Error(`Codex did not acknowledge ${method}.`)), 30_000);
				try {
					send({ id, method, params });
					for (;;) {
						const packet = await read();
						if (!packet.method && packet.id === id) {
							if (packet.error) throw new Error(`Codex ${method}: ${packet.error.message}`);
							return packet.result;
						}
						if (onEvent) onEvent(packet);
						else if (packet.id !== undefined && packet.method) throw new Error(`Unexpected Codex request: ${packet.method}`);
					}
				} finally {
					clearTimeout(timer);
				}
			},
		};
		signal?.addEventListener("abort", stop, { once: true });
		try {
			signal?.throwIfAborted();
			await client.request("initialize", { clientInfo: { name: "learnharness", version: metadata.version }, capabilities: { experimentalApi: true } });
			send({ method: "initialized", params: {} });
			const account = z.object({ account: z.object({ type: z.string() }).nullable() }).parse(await client.request("account/read", { refreshToken: false }));
			if (account.account?.type !== "chatgpt") throw new Error("Sign in to Codex with ChatGPT using codex login.");
			return await run(client, cwd);
		} finally {
			signal?.removeEventListener("abort", stop);
			stop();
			await closed;
			lines.close();
		}
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

export interface CodexClient {
	request(method: string, params: object, onEvent?: (packet: Packet) => void): Promise<unknown>;
	read(): Promise<Packet>;
}
