/**
 * ChatStore — the fs JSON adapter (one file per chat in data/chats/).
 *
 * Implements core/ports.ts ChatStore; the record shapes live in
 * core/contracts.ts (ChatRecord/ChatSummary). Idioms: sync fs, tiny
 * records, id-guarded filenames, JSON with tab indentation. Wired in the
 * composition root (src/server/stores.ts); nothing else constructs it.
 */

import fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { PATHS } from "../../config.ts";
import { emit } from "../core/events.ts";
import type { ChatStore } from "../core/ports.ts";
import type { ChatRecord, ChatSettings, ChatSummary, ExtractionRunUsage, ImageSnapshot, PlanTree, SideChatThread, TurnUsage } from "../core/contracts.ts";
import { CURRENT_CHAT_VERSION } from "../core/contracts.ts";
import type { LhMessage } from "../core/native-messages.ts";
import { activeProblemOf, danglingQuestionOf } from "../core/native-messages.ts";
import { phaseAt3Lh } from "../core/phases.ts";
import { fileVersion } from "./file-version.ts";
import { removeLeftoverTemps, writeFileAtomicSync } from "./atomic-write.ts";

const validId = /^[A-Za-z0-9_-]+$/;

function chatFile(id: string): string {
	if (!validId.test(id)) throw new Error(`Invalid chat id: ${id}`);
	return path.join(/* turbopackIgnore: true */ PATHS.chats, `${id}.json`);
}

/** THE SILENCE LAW (push S6, 2026-10-02): chats-changed announces ONLY
 *  list-SHAPE mutations — createChat, renameChat, deleteChat (below,
 *  each emits post-write). The content writers (saveMessages,
 *  appendTurnUsage, appendExtractionUsage, saveSettings, saveTree) are
 *  DELIBERATELY SILENT: saveMessages fires per turn-persist and would
 *  spam the bus, and every list-visible change it causes (title, order,
 *  phase, busy, pendingQuestion) is already announced by turn-started /
 *  turn-settled, which the sidebar refetches on. Silence here is law,
 *  not oversight. */
function createChat(title: string, kind?: "practice"): ChatRecord {
	const now = new Date().toISOString();
	const record: ChatRecord = {
		id: `chat_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`,
		title: title.trim() || "Untitled session",
		createdAt: now,
		updatedAt: now,
		messages: [],
		// Practice sessions carry the marker; teach stays ABSENT (absence
		// reads as teach — pre-practice records never migrate).
		...(kind === "practice" ? { kind: "practice" as const } : {}),
	};
	fs.mkdirSync(PATHS.chats, { recursive: true });
	writeChat(record);
	emit("chats-changed", {});
	return { ...record, version: CURRENT_CHAT_VERSION }; // the in-memory twin of what landed on disk
}

/** THE WRITE CHOKE POINT (schema-versioning wave, owner 2026-10-10): every
 *  record persist goes through here and carries the CURRENT version stamp —
 *  lazy migration means existing files only get stamped on their next write.
 *  A future-version guard lives on the read side (getChat). */
function writeChat(record: ChatRecord): void {
	writeFileAtomicSync(chatFile(record.id), JSON.stringify({ ...record, version: CURRENT_CHAT_VERSION }, null, "\t"), { allowInPlaceFallback: true });
	summaries.delete(record.id);
}

export class ChatStorageError extends Error {
	constructor(message: string, cause?: unknown) {
		super(message, { cause });
		this.name = "ChatStorageError";
	}
}

const summaries = new Map<string, { version: string; summary: ChatSummary }>();
const utf8 = new TextDecoder("utf-8", { fatal: true });

function readChat(id: string): ChatRecord | "unsupported" | null {
	if (!validId.test(id)) return null;
	let bytes: Buffer;
	try {
		bytes = fs.readFileSync(chatFile(id));
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw new ChatStorageError("Could not read the saved session.", error);
	}
	try {
		const record = JSON.parse(utf8.decode(bytes));
		if (typeof record?.version === "number" && record.version > CURRENT_CHAT_VERSION) {
			console.error(`[chat ${id}] record stamped with schema version ${record.version} > ${CURRENT_CHAT_VERSION} — this app build is older; refusing to read it`);
			return "unsupported";
		}
		if (record?.id !== id || typeof record.title !== "string" || typeof record.createdAt !== "string" ||
			typeof record.updatedAt !== "string" || !Array.isArray(record.messages) ||
			(record.version !== undefined && (!Number.isSafeInteger(record.version) || record.version < 1)) ||
			(record.kind !== undefined && record.kind !== "teach" && record.kind !== "practice") ||
			[record.tree, record.settings, record.imageSnapshots].some(v => v !== undefined && (v === null || typeof v !== "object" || Array.isArray(v))) ||
			[record.turns, record.extractions, record.sideChats].some(v => v !== undefined && !Array.isArray(v)) ||
			!record.messages.every((m: unknown) => m !== null && typeof m === "object" && "role" in m && typeof m.role === "string")) {
			throw new Error("Invalid session record");
		}
		return record as ChatRecord;
	} catch {
		// JSON parser errors may quote the learner's transcript.
		throw new ChatStorageError("The saved session is damaged and could not be read.");
	}
}

function getChat(id: string): ChatRecord | null {
	const record = readChat(id);
	return record === "unsupported" ? null : record;
}

function getChatSummary(id: string, onUnreadable?: (id: string) => void): ChatSummary | null {
	try {
		const version = fileVersion(chatFile(id));
		if (version === undefined) {
			summaries.delete(id);
			return null;
		}
		const cached = summaries.get(id);
		if (cached && cached.version === version) return structuredClone(cached.summary);
		const record = readChat(id);
		if (!record || record === "unsupported") {
			summaries.delete(id);
			if (record === "unsupported") onUnreadable?.(id);
			return null;
		}
		const { messages, id: chatId, title, createdAt, updatedAt, settings, version: schemaVersion } = record;
		const summary = {
			id: chatId, title, createdAt, updatedAt,
			...(settings === undefined ? {} : { settings }),
			...(schemaVersion === undefined ? {} : { version: schemaVersion }),
			kind: record.kind ?? "teach",
			messageCount: messages.length,
			phase: phaseAt3Lh(messages),
			pendingQuestion: danglingQuestionOf(messages) !== null,
			pendingProblem: activeProblemOf(messages) !== null,
		};
		summaries.set(id, { version, summary });
		return structuredClone(summary);
	} catch (error) {
		summaries.delete(id);
		console.error(`[chat ${id}] ${error instanceof ChatStorageError ? error.message : "Could not read the saved session summary."}`);
		onUnreadable?.(id);
		return null;
	}
}

function listChats(onUnreadable?: (id: string) => void): ChatSummary[] {
	let files: string[];
	try {
		files = fs.readdirSync(/* turbopackIgnore: true */ PATHS.chats);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") { summaries.clear(); return []; }
		throw new ChatStorageError("Could not read the saved session directory.", error);
	}
	const ids = new Set(files.filter(name => name.endsWith(".json")).map(name => name.slice(0, -5)));
	for (const id of summaries.keys()) if (!ids.has(id)) summaries.delete(id);
	const list: ChatSummary[] = [];
	for (const id of ids) {
		const summary = getChatSummary(id, onUnreadable);
		if (summary) list.push(summary);
	}
	return list.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

/** Persist the full native message list (the record IS the agent state —
 *  Wave B: replay is state.messages = record.messages). SILENT by the
 *  events law — see the SILENCE LAW comment at createChat. */
function saveMessages(id: string, messages: LhMessage[]): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Side-delivery watermarks are part of the appended native entries,
	// so input + updates commit together without mutating thread history.
	record.messages = messages;
	record.updatedAt = new Date().toISOString();
	writeChat(record);
}

/** A synchronous read/merge/write keeps concurrent worker and turn writes from losing snapshots. */
function saveImageSnapshot(id: string, snapshotId: string, image: ImageSnapshot): void {
	if (!/^[a-f0-9]{64}$/.test(snapshotId) || createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex") !== snapshotId) {
		throw new Error("Invalid image snapshot identity");
	}
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	if (record.imageSnapshots?.[snapshotId]) return;
	record.imageSnapshots = { ...record.imageSnapshots, [snapshotId]: {
		mimeType: image.mimeType, data: image.data, width: image.width, height: image.height,
	} };
	writeChat(record);
}

/** Append one usage entry to the record's turn log — idempotent per
 * turn id: each REQUEST carries its own id, so a replay of the same turn's
 * persist appends once, while continuation turns (which share a response
 *  message id) each keep their usage. */
function appendTurnUsage(id: string, entry: TurnUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.turns = record.turns?.some((t) => t.id === entry.id)
		? record.turns
		: [...(record.turns ?? []), entry];
	writeChat(record);
}

/** Append one extraction-run usage entry to the record's extractions
 * log — idempotent per startedAt: a retry that reaches the append twice
 * (abort replays) does not double-count spend. */
function appendExtractionUsage(id: string, entry: ExtractionRunUsage): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.extractions = record.extractions?.some((r) => r.startedAt === entry.startedAt)
		? record.extractions
		: [...(record.extractions ?? []), entry];
	writeChat(record);
}

/** Persist the per-chat model/thinking settings — replace-whole (the
 * picker sends the complete object; absent = config defaults). */
function saveSettings(id: string, settings: ChatSettings): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	// Like saveTree: a settings tweak is not conversation activity, so it
	// deliberately does NOT bump updatedAt (sidebar order must not churn).
	record.settings = settings;
	writeChat(record);
}

/** Rename a session (the header's click-to-edit title, 2026-09-17). Like
 * saveSettings, a rename is NOT conversation activity: updatedAt stays put
 * so sidebar order never churns. Same fallback as createChat — the empty
 * string becomes "Untitled session" (the API gate rejects it first; this
 * is the honest floor for any other caller). */
function renameChat(id: string, title: string): ChatRecord {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.title = title.trim() || "Untitled session";
	writeChat(record);
	emit("chats-changed", {});
	return record;
}

/** Delete the session record file entirely (session-deletion wave 6,
 *  owner 2026-09-22). False when the id is unknown — the route turns that
 *  into a 404. The record's graph traces and jobs are the route's
 *  choreography (core/graph-deletion.ts), not the store's. */
function deleteChat(id: string): boolean {
	if (!getChat(id)) return false;
	try {
		fs.unlinkSync(chatFile(id));
		summaries.delete(id);
		removeLeftoverTemps(chatFile(id));
		emit("chats-changed", {}); // only a real removal — the present-entry law
		return true;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw new ChatStorageError("Could not delete the saved session.", error);
	}
}

/** Persist the session plan tree (plan tools call this in execute). */
function saveTree(id: string, tree: PlanTree): void {
	const record = getChat(id);
	if (!record) throw new Error(`Chat not found: ${id}`);
	record.tree = tree;
	// Deliberately does NOT bump updatedAt: tree mutations piggyback on the
	// turn's saveMessages, and sidebar ordering shouldn't churn on tree edits.
	writeChat(record);
}

/** Side-question threads (2026-11-02): one synchronous read-modify-write,
 *  so a concurrent turn's saveMessages (which re-reads the record) never
 *  loses a thread and a thread write never loses messages. Null when the
 *  chat is gone (a side answer finishing after session deletion). Silent
 *  and not conversation activity, like saveSettings. */
function updateSideChats(id: string, update: (threads: SideChatThread[]) => SideChatThread[]): SideChatThread[] | null {
	const record = getChat(id);
	if (!record) return null;
	const next = update(record.sideChats ?? []);
	if (next.length > 0) record.sideChats = next;
	else delete record.sideChats;
	writeChat(record);
	return next;
}

export const chatStore: ChatStore = {
	createChat,
	getChat,
	getChatSummary,
	listChats,
	saveMessages,
	saveImageSnapshot,
	saveTree,
	saveSettings,
	renameChat,
	deleteChat,
	appendTurnUsage,
	appendExtractionUsage,
	updateSideChats,
};
