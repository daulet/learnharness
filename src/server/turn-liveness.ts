/** Next route entries share one process-local owner per chat. The teacher's
 * deadline requests cancellation in runPiTurn. Only settlement releases the
 * claim because the agent may still be executing tools after cancellation. */
import { emit } from "../core/events.ts";
import { clearTurnFailure } from "./turn-runs.ts";

const g = globalThis as typeof globalThis & { __lhTurnRegistry?: Map<string, object> };
const owners = g.__lhTurnRegistry ??= new Map<string, object>();

export function beginTurn(chatId: string, owner: object = {}): boolean {
	if (owners.has(chatId)) return false;
	clearTurnFailure(chatId);
	owners.set(chatId, owner);
	emit("turn-started", { chatId });
	return true;
}

export function endTurn(chatId: string, owner?: object): void {
	if (owner && !isTurnOwner(chatId, owner)) return;
	if (owners.delete(chatId)) emit("turn-settled", { chatId });
}

export function isTurnOwner(chatId: string, owner: object): boolean {
	return owners.get(chatId) === owner;
}

export function isTurnRunning(chatId: string): boolean {
	return owners.has(chatId);
}
