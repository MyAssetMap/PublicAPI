"use strict";

// The pass/fail checks of a comparison run: each problem that would lose a
// feature in the caller's store fails, and the accepted differences do not.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { checkLayer, checkRetired, shapeOf } = require("../compare/checks");

const RING = [[0, 0], [1, 0], [1, 1], [0, 0]];
const POLYGON = { type: "Polygon", coordinates: [RING] };
const ONE_PART = { type: "MultiPolygon", coordinates: [[RING]] };
const TWO_PARTS = { type: "MultiPolygon", coordinates: [[RING], [RING]] };
const OPTIONS = { requiredKeys: ["id", "price", "note"], unchangedKeys: ["status"] };

function feature(id, extra, geometry) {
	return {
		type: "Feature",
		geometry: geometry === undefined ? POLYGON : geometry,
		properties: { id, price: "$1.00", note: null, status: "Open", mamid: Number(id) || 90, ...extra },
	};
}

function reply(features) {
	return { success: true, message: "ok", data: { type: "FeatureCollection", features } };
}

function failures(oldList, newList, options) {
	const { passed, failed } = checkLayer(reply(oldList), reply(newList), options || OPTIONS);
	assert.equal(passed, failed.length === 0);
	return failed.map((f) => f.name + ": " + f.count);
}

const OLD = [feature("1"), feature("2")];

test("the accepted differences pass: order, one-part shapes, blank text, number ids, new features", () => {
	const oldList = [feature("1", { note: "" }), feature("2", { status: "" })];
	const newList = [
		feature(2, { status: null }, ONE_PART),
		feature("1", { note: null }, ONE_PART),
		feature("3", { mamid: 1000000003 }, ONE_PART),
	];
	const result = checkLayer(reply(oldList), reply(newList), { requiredKeys: ["id", "note"], unchangedKeys: [] });
	assert.deepEqual(result.failed, []);
	assert.deepEqual(result.notes, ["1 features only in the new reply"]);
});

test("an id that is lost, blank, repeated or not a whole number fails", () => {
	assert.deepEqual(failures(OLD, [feature("1")]), [
		"`id` in the old reply only: 1",
		"old `mamid` not in the new reply: 1",
	]);
	for (const id of [null, "", " ", "0", 0]) {
		assert.deepEqual(failures(OLD, [...OLD, feature(id)]), [
			"`id` blank: 1",
			...(id === null ? ["`id` was never null and now is: 1"] : []),
		]);
	}
	assert.deepEqual(failures(OLD, [...OLD, feature("2", { mamid: 3 })]), ["`id` used more than once: 1"]);
	assert.deepEqual(failures(OLD, [...OLD, feature("A7")]), ["`id` not a whole number: 1"]);
	// Already so in the old reply: still a failure, with the old count beside it.
	const { failed } = checkLayer(reply([...OLD, feature("")]), reply([...OLD, feature("")]), OPTIONS);
	assert.deepEqual(failed, [{ name: "`id` blank", count: 1, old: 1, ids: [] }]);
});

test("a mamid that changed, repeats or needs more than 32 bits fails", () => {
	assert.deepEqual(failures(OLD, [feature("1"), feature("2", { mamid: 7 })]), [
		"`mamid` changed: 1",
		"old `mamid` not in the new reply: 1",
	]);
	assert.deepEqual(failures(OLD, [...OLD, feature("3", { mamid: 2 })]), ["`mamid` used more than once: 1"]);
	for (const mamid of [2147483648, 1000000000003, "3", null, 1.5]) {
		assert.deepEqual(failures(OLD, [...OLD, feature("3", { mamid })]), [
			"`mamid` not a whole number up to 2147483647: 1",
		]);
	}
	assert.deepEqual(failures(OLD, [...OLD, feature("3", { mamid: 2147483647 })]), []);
});

test("an old mamid that is gone fails, whatever the feature's id", () => {
	const gone = "old `mamid` not in the new reply";
	// The features 31 to 34 have no id in the old system, so no pair shows them.
	const oldList = [...OLD, ...[31, 32, 33, 34].map((mamid) => feature("", { mamid }))];
	const moved = (numbers) => [...OLD, ...numbers.map((mamid, i) => feature(String(42 + i), { mamid }))];
	// One is not in the id map, so it has a new number. Its id is filled in now,
	// and nothing else fails.
	const gap = checkLayer(reply(oldList), reply(moved([31, 32, 33, 1000000042])), OPTIONS);
	assert.deepEqual(gap.failed, [{ name: gone, count: 1, old: undefined, ids: [34] }]);
	// Up to three numbers are named.
	const none = checkLayer(reply(oldList), reply(moved([1000000039, 1000000040, 1000000041, 1000000042])), OPTIONS);
	assert.deepEqual(none.failed, [{ name: gone, count: 4, old: undefined, ids: [31, 32, 33] }]);
	// A full map passes, and so does a feature drawn since, with a new number.
	assert.deepEqual(failures(oldList, moved([31, 32, 33, 34])), []);
	assert.deepEqual(failures(oldList, moved([31, 32, 33, 34, 1000000099])), []);
});

test("a name the caller reads must stay; one that was never there is only noted", () => {
	const without = (f, key) => {
		delete f.properties[key];
		return f;
	};
	assert.deepEqual(failures(OLD, [feature("1"), without(feature("2"), "note")]), ["`note` missing: 1"]);
	const result = checkLayer(reply(OLD), reply(OLD), { requiredKeys: ["absent"] });
	assert.equal(result.passed, true);
	assert.deepEqual(result.notes, ["`absent` is in neither reply"]);
});

test("a field that was never null must stay so, empty text included", () => {
	assert.deepEqual(failures([feature("1", { price: "" })], [feature("1", { price: null })]), [
		"`price` was never null and now is: 1",
	]);
	// On a new feature too, and without named keys every old field counts.
	assert.deepEqual(failures(OLD, [...OLD, feature("3", { price: null })]), ["`price` was never null and now is: 1"]);
	assert.deepEqual(failures(OLD, [feature("1"), feature("2", { status: null })], {}), [
		"`status` was never null and now is: 1",
	]);
});

test("new null, empty and multi-part shapes fail; those of the old reply do not", () => {
	const empty = [
		null,
		{ type: "Polygon", coordinates: [] },
		{ type: "Polygon", coordinates: [[]] },
		{ type: "MultiPolygon", coordinates: [] },
		{ type: "MultiPolygon", coordinates: [[]] },
		{ type: "MultiPolygon", coordinates: [[[]]] },
		{ type: "MultiPolygon", coordinates: [[[]], [[]]] },
	];
	for (const geometry of empty) {
		assert.equal(shapeOf(geometry), "null");
		assert.deepEqual(failures(OLD, [feature("1"), feature("2", {}, geometry)]), ["shape newly null or empty: 1"]);
	}
	assert.equal(shapeOf(POLYGON), "polygon");
	assert.equal(shapeOf(ONE_PART), "polygon");
	assert.equal(shapeOf(TWO_PARTS), "multi-part");
	assert.deepEqual(failures(OLD, [feature("1"), feature("2", {}, TWO_PARTS)]), ["shape newly in several parts: 1"]);
	assert.deepEqual(failures(OLD, [...OLD, feature("3", {}, TWO_PARTS)]), ["shape newly in several parts: 1"]);
	const point = { type: "Point", coordinates: [1, 2] };
	assert.deepEqual(failures(OLD, [feature("1"), feature("2", {}, point)]), ["shape newly of another type: 1"]);
	assert.deepEqual(failures(OLD, [...OLD, feature("3", {}, point)]), ["shape newly of another type: 1"]);
	const same = [feature("1", {}, TWO_PARTS), feature("2", {}, point), feature("3", {}, null)];
	assert.deepEqual(failures(same, same), []);
});

test("changed date or status text fails and names the feature by id only", () => {
	const { failed } = checkLayer(reply(OLD), reply([feature("1"), feature("2", { status: "Made Up" })]), OPTIONS);
	assert.deepEqual(failed, [{ name: "`status` changed", count: 1, old: undefined, ids: ["2"] }]);
});

test("a failed reply fails; a retired layer must be a successful empty list", () => {
	const refused = { success: false, message: "API Error" };
	assert.equal(checkLayer(reply(OLD), refused, OPTIONS).passed, false);
	assert.equal(checkRetired(reply([])).passed, true);
	assert.equal(checkRetired(reply(OLD)).passed, false);
	assert.equal(checkRetired(refused).passed, false);
});

test("run.js reports the checks, exits 1 when one fails, and covers retired layers", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-checks-"));
	try {
		const save = (side, layer, value) => {
			fs.mkdirSync(path.join(dir, side), { recursive: true });
			fs.writeFileSync(path.join(dir, side, layer + ".json"), JSON.stringify(value));
		};
		const run = (name) => {
			const config = path.join(dir, name + ".json");
			const outDir = path.join(dir, "out-" + name);
			fs.writeFileSync(
				config,
				JSON.stringify({
					layers: [1],
					retired: [3],
					mapID: 1,
					outDir,
					checks: OPTIONS,
					old: { mode: "dir", dir: path.join(dir, "old") },
					new: { mode: "dir", dir: path.join(dir, "new") },
				})
			);
			const script = path.join(__dirname, "..", "compare", "run.js");
			const child = spawnSync(process.execPath, [script, "--config", config], { encoding: "utf8" });
			const report = fs.readFileSync(path.join(outDir, fs.readdirSync(outDir)[0], "report.md"), "utf8");
			return { status: child.status, printed: child.stdout, report };
		};
		save("old", 1, reply(OLD));
		save("new", 1, reply(OLD));
		save("new", 3, reply([]));
		const good = run("good");
		assert.equal(good.status, 0, good.printed);
		assert.match(good.printed, /layer 1: SAME, checks PASS\nlayer 3: retired, checks PASS/);
		assert.match(good.report, /# Checks/);

		save("new", 3, { success: false, message: "Layer not found." });
		const bad = run("bad");
		assert.equal(bad.status, 1);
		assert.match(bad.printed, /layer 3: retired, checks FAIL \(1\)/);
		assert.match(bad.report, /Layer 3: FAIL/);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
});
