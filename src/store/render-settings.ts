/**
 * Server-side persistence for the graph render settings (the settings-panel
 * controls): data/render-settings.json — read-modify-write, NOT a ledger.
 *
 * The shape, defaults, and sanitizer live in src/core/render-settings.ts
 * (pure, shared with the client). Existing settings objects are sanitized
 * for the graph view. An unreadable record blocks replacement.
 */

import fs from "node:fs";
import path from "node:path";
import { RENDER_SETTINGS_FILE } from "../../config.ts";
import { DEFAULT_RENDER_SETTINGS, sanitizeRenderSettings, type GraphRenderSettings } from "../core/render-settings.ts";
import { assertGraphFormat, ensureGraphFormat } from "./graph-format.ts";
import { readGraphText } from "./graph-transaction.ts";
import { writeFileAtomicSync } from "./atomic-write.ts";

/** The plugin file API exposes the original object, including legacy fields. */
export function readStoredRenderSettings(): Record<string, unknown> | null {
	assertGraphFormat();
	const raw = readGraphText(RENDER_SETTINGS_FILE);
	if (raw === undefined) return null;
	const value: unknown = JSON.parse(raw);
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new Error("Expected a settings object in render-settings.json");
	return value as Record<string, unknown>;
}

/** The persisted settings, or null when no file exists yet (first boot). */
export function readRenderSettings(): GraphRenderSettings | null {
	const stored = readStoredRenderSettings();
	return stored === null ? null : sanitizeRenderSettings(stored);
}

/** Persist settings (sanitized). Returns what was written. */
export function writeRenderSettings(raw: unknown): GraphRenderSettings {
	readStoredRenderSettings();
	const settings = sanitizeRenderSettings(raw);
	fs.mkdirSync(path.dirname(RENDER_SETTINGS_FILE), { recursive: true });
	ensureGraphFormat(); // the lazy format stamp (graph-format.ts)
	writeFileAtomicSync(RENDER_SETTINGS_FILE, JSON.stringify(settings, null, "\t"), { allowInPlaceFallback: true });
	return settings;
}

export { DEFAULT_RENDER_SETTINGS };
