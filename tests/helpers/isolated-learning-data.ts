/** Import before modules that resolve the store paths at startup. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "lh-test-profile-"));
process.env.LH_DATA_DIR = join(directory, "data");
process.env.LH_AUTH_FILE = join(directory, "auth.json");
after(() => rmSync(directory, { recursive: true, force: true }));
