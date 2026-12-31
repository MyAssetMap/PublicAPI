"use strict";

// The comparison harness: what counts as a difference, and that saved
// replies (customer data) do not outlive a failed run.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { compareLayer, renderReport } = require("../compare/diff");

const COMPARE = path.join(__dirname, "..", "compare");

function reply(properties, extra) {
	return {
		success: true,
		message: "ok",
		data: {
			type: "FeatureCollection",
			features: [
				Object.assign(
					{ type: "Feature", geometry: { type: "Point", coordinates: [1, 2] }, properties },
					extra
				),
			],
		},
	};
}

function withTempDir(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-compare-"));
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
}

test("reports differences in keys named like Object.prototype members", () => {
	for (const key of ["__proto__", "constructor"]) {
		const make = (v) => reply(JSON.parse('{"id": "1", "mamid": 1, "' + key + '": "' + v + '"}'));
		const result = compareLayer(make("a"), make("b"));
		assert.equal(result.verdict, "DIFFERS");
		assert.equal(result.valueMismatches[key], 1);
		assert.deepEqual(result.examples[key], [{ old: "a", new: "b" }]);
		assert.equal(compareLayer(make("a"), make("a")).verdict, "SAME");

		const missing = compareLayer(make("a"), reply({ id: "1" }));
		assert.equal(missing.keysOnlyOld[key], 1);
	}
});

test("a different feature-level value is a difference", () => {
	const result = compareLayer(reply({ id: "1", mamid: 1 }, { id: "A" }), reply({ id: "1", mamid: 1 }, { id: "B" }));
	assert.equal(result.verdict, "DIFFERS");
	assert.equal(result.featureLevelMismatches.id, 1);
	const report = renderReport([{ layer: 1, result }], {});
	assert.match(report, /Feature-level value mismatches: `id` 1/);
	assert.equal(
		compareLayer(reply({ id: "1", mamid: 1 }, { id: "A" }), reply({ id: "1", mamid: 1 }, { id: "A" })).verdict,
		"SAME"
	);
});

test("saved replies are removed when the second source fails and keepReplies is false", () => {
	withTempDir((dir) => {
		fs.mkdirSync(path.join(dir, "saved"));
		fs.writeFileSync(path.join(dir, "saved", "1.json"), JSON.stringify(reply({ id: "1" })));
		const run = (keepReplies) => {
			const outDir = path.join(dir, "out-" + keepReplies);
			const config = path.join(dir, "config.json");
			fs.writeFileSync(
				config,
				JSON.stringify({
					layers: [1],
					mapID: 1,
					outDir,
					keepReplies,
					old: { mode: "dir", dir: path.join(dir, "saved") },
					new: { mode: "no-such-mode" },
				})
			);
			const child = spawnSync(process.execPath, [path.join(COMPARE, "run.js"), "--config", config]);
			assert.equal(child.status, 2);
			return fs.existsSync(path.join(outDir, fs.readdirSync(outDir)[0], "old", "1.json"));
		};
		assert.equal(run(true), true);
		assert.equal(run(false), false);
	});
});

test("a malformed input file is named, and none of its contents are printed", () => {
	withTempDir((dir) => {
		const bad = path.join(dir, "old", "1.json");
		const ids = path.join(dir, "ids.json");
		const badIds = path.join(dir, "bad-ids.json");
		fs.mkdirSync(path.join(dir, "old"));
		fs.writeFileSync(ids, '{"1": 2}');
		const stub = path.join(COMPARE, "offline-stubs", "tools", "tiles.js");
		fs.writeFileSync(
			path.join(dir, "index.js"),
			"exports.handler = async () => require(" + JSON.stringify(stub) + ").getJSONByLayerID(1, () => {});"
		);
		const old = path.join(dir, "old");
		const cases = [
			["make-fake-data.js", ["--old", old, "--out", path.join(dir, "out")], bad],
			["make-layer-map.js", ["--old", old, "--layer-map-in", ids, "--out", path.join(dir, "out")], bad],
			["make-layer-map.js", ["--old", old, "--layer-map-in", badIds], badIds],
			["run.js", ["--config", badIds], badIds],
			["fake-new-api.js", ["--data", old], bad],
			// The offline bundle's old path, through the handler invoker.
			["invoke-handler.js", ["--bundle", dir, "--out", path.join(dir, "out"), "--layers", "1"], bad],
		];
		// Broken at the start, in the middle and at the end.
		for (const text of ["MADEUPVALUE", '{"owner": MADEUPVALUE}', '{"owner": "MADEUPVALUE"']) {
			fs.writeFileSync(bad, text);
			fs.writeFileSync(badIds, text);
			for (const [script, args, file] of cases) {
				const child = spawnSync(process.execPath, [path.join(COMPARE, script), ...args], {
					encoding: "utf8",
					env: { ...process.env, FAKE_API_KEY: "fake", COMPARE_PUBLIC_KEY: "fake", OLD_SNAPSHOT_DIR: old },
					timeout: 10000,
				});
				const printed = child.stdout + child.stderr;
				assert.ok(child.status > 0, script);
				assert.ok(printed.includes(file + " is not valid JSON"), script + ": " + printed);
				assert.ok(!/MADE|owner/.test(printed), script + ": " + printed);
			}
		}
	});
});

test("the fake data's layer map keeps the old reply's key order", () => {
	withTempDir((dir) => {
		const old = path.join(dir, "old");
		fs.mkdirSync(old);
		const saved = reply({ mamid: 2, b: "B" });
		saved.data.features.push(reply({ mamid: 1, a: "A" }).data.features[0]);
		fs.writeFileSync(path.join(old, "1.json"), JSON.stringify(saved));
		const child = spawnSync(process.execPath, [
			path.join(COMPARE, "make-fake-data.js"), "--old", old, "--out", path.join(dir, "fake"),
		]);
		assert.equal(child.status, 0);
		const map = JSON.parse(fs.readFileSync(path.join(dir, "fake", "layer-map.json"), "utf8"));
		assert.deepEqual(map["1"].keys, ["b", "a"]);
	});
});
