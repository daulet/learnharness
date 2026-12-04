"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import type { UserSettings } from "@/src/core";
import { notifySettingsSaved, useSettingsSaved } from "@/components/settings-signal";

export function useCliSetting(section: "claudeCode" | "codex") {
	const label = section === "claudeCode" ? "Claude Code" : "Codex";
	const [enabled, setEnabled] = useState(false);
	const [loaded, setLoaded] = useState(false);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const settingsRead = useRef<AbortController | null>(null);
	const settingsWrite = useRef<AbortController | null>(null);

	const read = useCallback(async () => {
		settingsRead.current?.abort();
		const controller = new AbortController();
		settingsRead.current = controller;
		setLoaded(false);
		try {
			const response = await fetch("/api/settings", { cache: "no-store", signal: controller.signal });
			if (!response.ok) throw new Error("settings unavailable");
			const body = await response.json() as { settings: UserSettings | null };
			if (!controller.signal.aborted) {
				setEnabled(body.settings?.[section]?.enabled === true);
				setLoaded(true);
				setError(null);
			}
		} catch {
			if (!controller.signal.aborted) setError(`Could not load ${label} settings.`);
		}
	}, [section, label]);
	useEffect(() => {
		void read();
		return () => { settingsRead.current?.abort(); settingsWrite.current?.abort(); };
	}, [read]);
	useSettingsSaved((saved) => { if (section === saved) void read(); });

	const save = async (next: boolean) => {
		const controller = new AbortController();
		settingsWrite.current = controller;
		settingsRead.current?.abort();
		setSaving(true);
		setError(null);
		try {
			const response = await fetch(`/api/settings/${section}`, { method: "PUT", headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ enabled: next }), signal: controller.signal });
			if (!response.ok) throw new Error("settings write failed");
			const body = await response.json() as { settings: UserSettings };
			const saved = body.settings?.[section]?.enabled;
			if (typeof saved !== "boolean") throw new Error("invalid settings response");
			if (!controller.signal.aborted) {
				setEnabled(saved);
				notifySettingsSaved(section);
			}
		} catch {
			if (!controller.signal.aborted) setError(`Could not save ${label} settings.`);
		} finally {
			if (!controller.signal.aborted) setSaving(false);
		}
	};

	return { enabled, loaded, saving, error, save };
}
