"use strict";

// Builds real zips from a dummy "deployed" bundle and checks file modes:
// world-readable inside the zip (Lambda runs as another user), private outside.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync, spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "..", "deploy", "build-bundle.sh");
const missing = ["bash", "zip", "unzip", "openssl"].filter(
	(tool) => spawnSync("sh", ["-c", "command -v " + tool]).status !== 0
);

function modeOf(file) {
	return (fs.statSync(file).mode & 0o777).toString(8);
}

for (const mode of ["temp", "live"]) {
	test(
		"--mode " + mode + ": files are world-readable in the zip and private on disk",
		{ skip: missing.length ? "needs " + missing.join(", ") : false },
		() => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-bundle-"));
			try {
				const src = path.join(dir, "src");
				for (const file of ["node_modules/x/index.js", "tools/util.js", "tools/config.js"]) {
					fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true });
					fs.writeFileSync(path.join(src, file), "// dummy\n", { mode: 0o600 });
				}
				const deployed = path.join(dir, "deployed.zip");
				execFileSync("zip", ["-q", "-r", deployed, "."], { cwd: src });
				const layerMap = path.join(dir, "map.json");
				fs.writeFileSync(layerMap, '{"1": 2}', { mode: 0o600 });

				const out = path.join(dir, "out.zip");
				execFileSync("bash", [
					SCRIPT, "--mode", mode, "--from", deployed, "--out", out, "--layer-map", layerMap,
				]);
				assert.equal(modeOf(out), "600");
				if (mode === "temp") assert.equal(modeOf(out + ".test-key"), "600");

				const entries = execFileSync("unzip", ["-Z", out], { encoding: "utf8" })
					.split("\n")
					.filter((line) => /^[-d][rwx-]{9} /.test(line))
					.map((line) => ({ mode: line.slice(0, 10), name: line.trim().split(/\s+/).pop() }));
				const names = entries.map((e) => e.name);
				for (const name of [
					"index.js", "tools/config.js", "newSystem/client.js", "newSystem-data/layer-map.json",
				]) {
					assert.ok(names.includes(name), name);
				}
				for (const e of entries) {
					assert.equal(e.mode, e.name.endsWith("/") ? "drwxr-xr-x" : "-rw-r--r--", e.name);
				}
			} finally {
				fs.rmSync(dir, { recursive: true });
			}
		}
	);
}
