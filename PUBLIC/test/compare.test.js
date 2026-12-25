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
