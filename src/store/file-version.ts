import fs from "node:fs";

/** Identity of the current file contents for process-local read caches.
 * An atomic replacement can preserve both mtime and length. */
export function fileVersion(file: string): string | undefined {
	try {
		const stat = fs.statSync(file, { bigint: true });
		return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
