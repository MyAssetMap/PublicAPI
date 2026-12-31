"use strict";

// The layer map generator, and that a generated map gives the old reply back
// through the fake move. Every value here is made up.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const { compareLayer } = require("../compare/diff");
const { loadLayers } = require("../compare/fake-new-api");
const { currencyNumber, describeFields, findRenames, numericKeys, plainNumber, sanitizeKey } = require("../compare/make-layer-map");
const { parseLayerMap, parseFeatureIdMap } = require("../newSystem/config");
const { toLegacyFeatureCollection } = require("../newSystem/reshape");

const COMPARE = path.join(__dirname, "..", "compare");

function features(list) {
	return list.map((properties) => ({
		type: "Feature",
		geometry: { type: "Point", coordinates: [1, 2] },
		properties,
	}));
}

function reply(list) {
	return { success: true, message: "ok", data: { type: "FeatureCollection", features: features(list) } };
}

function withTempDir(fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-layer-map-"));
	try {
		return fn(dir);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
}

function writeJSON(file, value) {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, JSON.stringify(value));
}

function readJSON(file) {
	return JSON.parse(fs.readFileSync(file, "utf8"));
}

function run(script, ...args) {
	return spawnSync(process.execPath, [path.join(COMPARE, script), ...args], { encoding: "utf8" });
}

const OLD = [
	{ id: 7, foo_: "a", price: "$1,234.00", frontage: 60, bar__2: "x", code: "12", empty: null, mamid: 1 },
	{ id: 8, foo_: null, price: "TBD", frontage: 60.5, bar__2: "y", code: "13", empty: null, mamid: 2 },
	{ id: 9, foo_: "c", price: "-$5.50", frontage: null, bar__2: null, code: "14", empty: null, mamid: 3 },
];
const FORMATS = { id: "number", price: "currency", frontage: "number" };
const RENAME = { foo_: "foo", bar__2: "bar_2" };

test("reads dollar amounts, negatives included, and nothing else", () => {
	assert.equal(currencyNumber("$1,234.50"), 1234.5);
	assert.equal(currencyNumber("-$5"), -5);
	assert.equal(currencyNumber("$-5.00"), -5);
	for (const text of ["1234", "TBD", "$", "-$-5", "$5 each"]) assert.equal(currencyNumber(text), null);
});

test("normalizes names as the new API does", () => {
	for (const [name, key] of [
		["foo_", "foo"],
		["foo__2", "foo_2"],
		["_Foo Bar", "foo_bar"],
		["2nd", "f_2nd"],
		["created_at", "f_created_at"],
		["___", null],
	]) {
		assert.equal(sanitizeKey(name), key);
	}
});

test("a field is currency when dollar text outnumbers plain numbers, and counts what changes", () => {
	const { formats, inexact } = describeFields(
		features([
			{ mostly: "$1.00", rarely: "10", note: "call first", mixed: 1 },
			{ mostly: "$2", rarely: "$3.00", note: "$5 off", mixed: "a" },
			{ mostly: "3", rarely: "1,000", note: null, mixed: 2 },
		])
	);
	assert.deepEqual([...formats], [["mostly", "currency"]]);
	assert.deepEqual([...inexact], [["mostly", 2], ["rarely", 2]]);
});

test("a tie between dollar text and plain numbers is currency", () => {
	const { formats, inexact } = describeFields(
		features([{ price: "$1.00" }, { price: "10" }, { price: "$2.00" }, { price: "20" }, { price: null }])
	);
	assert.deepEqual([...formats], [["price", "currency"]]);
	assert.deepEqual([...inexact], [["price", 2]]);
});

test("counts plain number text the move will rewrite", () => {
	const { formats, inexact } = describeFields(
		features([
			{ size: "1.50", count: "12", code: "007", mixed: "2.50" },
			{ size: "2.00", count: "0", code: "008", mixed: "n/a" },
			{ size: "3", count: null, code: "009", mixed: null },
		])
	);
	assert.equal(formats.size, 0);
	assert.deepEqual([...inexact], [["size", 2]]);
});

test("the fake move turns every amount in a price field into a number, whatever its format", () => {
	withTempDir((dir) => {
		const old = [
			{ few: "10", most: "$1.00", mamid: 1 },
			{ few: "2,000", most: "$2.00", mamid: 2 },
			{ few: "$3.00", most: "3", mamid: 3 },
		];
		writeJSON(path.join(dir, "old", "101.json"), reply(old));
		const child = run("make-fake-data.js", "--old", path.join(dir, "old"), "--out", path.join(dir, "fake"));
		assert.equal(child.status, 0, child.stderr);
		const rows = loadLayers(path.join(dir, "fake", "fake-api-data")).get(9001);
		assert.deepEqual(rows.map((r) => r.attributes.few), [10, 2000, 3]);
		assert.deepEqual(rows.map((r) => r.attributes.most), [1, 2, 3]);

		// So the comparison shows what the map cannot restore.
		const entry = parseLayerMap(readJSON(path.join(dir, "fake", "layer-map.json"))).get(101);
		assert.deepEqual([...entry.formats], [["most", "currency"]]);
		// The generator's count is the comparison's: canonical "10" is in neither.
		assert.deepEqual([...describeFields(features(old)).inexact], [["few", 2], ["most", 1]]);
		const { collection } = toLegacyFeatureCollection(rows, entry);
		const result = compareLayer(reply(old), { success: true, message: "ok", data: collection }, { matchKeys: [] });
		assert.deepEqual({ ...result.valueMismatches }, { few: 2, most: 1 });
	});
});

test("number text JavaScript cannot hold is never converted", () => {
	const tiny = "0." + "0".repeat(323) + "1";
	const huge = "9".repeat(400);
	for (const text of [tiny, huge, "-" + tiny, "-" + huge]) {
		assert.equal(plainNumber(text), null);
		assert.equal(currencyNumber("$" + text), null);
	}
	assert.equal(plainNumber("0.00"), 0);
	assert.equal(plainNumber("-2,000.50"), -2000.5);
	assert.equal(currencyNumber("$0.00"), 0);
	assert.deepEqual([...numericKeys(features([{ a: "1", b: "1", c: "0.00" }, { a: tiny, b: huge, c: "5" }]))], ["c"]);

	withTempDir((dir) => {
		const old = [
			{ size: tiny, price: "$1.00", mamid: 1 },
			{ size: "2", price: "$" + huge, mamid: 2 },
			{ size: huge, price: tiny, mamid: 3 },
		];
		writeJSON(path.join(dir, "old", "101.json"), reply(old));
		const child = run("make-fake-data.js", "--old", path.join(dir, "old"), "--out", path.join(dir, "fake"));
		assert.equal(child.status, 0, child.stderr);
		const rows = loadLayers(path.join(dir, "fake", "fake-api-data")).get(9001);
		assert.deepEqual(rows.map((r) => r.attributes.size), [tiny, "2", huge]);
		assert.deepEqual(rows.map((r) => r.attributes.price), [1, "$" + huge, tiny]);
	});
});

test("does not guess renames for fields that share a new name", () => {
	const found = findRenames(
		["foo_", "foo", "foo__2", "bar_"],
		features([{ foo_: null, foo: "1", foo__2: null, bar_: null, foo_2: "2", foo_2_3: "3", bar: "4" }])
	);
	assert.deepEqual([...found.rename], [["bar_", "bar"]]);
	assert.deepEqual(found.unclear, ["foo_", "foo", "foo__2"]);
});

test("generates keys, formats and renames from saved replies, printing no values", () => {
	withTempDir((dir) => {
		writeJSON(path.join(dir, "old", "101.json"), reply(OLD));
		// The new path without renames: old names blank, new names extra.
		writeJSON(
			path.join(dir, "new", "101.json"),
			reply(OLD.map((p) => ({ ...p, foo_: null, bar__2: null, foo: p.foo_, bar_2: p.bar__2 })))
		);
		writeJSON(path.join(dir, "ids.json"), { 101: 9001, 102: 9002 });
		const args = ["--old", path.join(dir, "old"), "--layer-map-in"];
		const out = path.join(dir, "out");
		const file = path.join(out, "layer-map.json");

		const child = run("make-layer-map.js", ...args, path.join(dir, "ids.json"), "--new", path.join(dir, "new"), "--out", out);
		assert.equal(child.status, 0, child.stderr);
		const expected = {
			101: {
				layerId: 9001,
				keys: ["id", "foo_", "price", "frontage", "bar__2", "code", "empty"],
				formats: FORMATS,
				rename: RENAME,
			},
			102: { layerId: 9002 },
		};
		assert.deepEqual(readJSON(file), expected);
		assert.match(child.stdout, /layer 102: no saved old reply/);
		assert.ok(!child.stdout.includes("TBD") && !child.stdout.includes("1,234"));

		// Run again from the generated map: the renames found before are kept.
		const again = run("make-layer-map.js", ...args, file, "--out", out);
		assert.equal(again.status, 0, again.stderr);
		assert.deepEqual(readJSON(file), expected);

		// Without new replies the likely renames are named, not mapped.
		const blind = run("make-layer-map.js", ...args, path.join(dir, "ids.json"), "--out", out);
		assert.equal(readJSON(file)[101].rename, undefined);
		assert.match(blind.stdout, /likely renames are not mapped: "foo_", "bar__2"/);
	});
});

test("the fake move exercises prices, numbers and renames, and its map undoes them", () => {
	withTempDir((dir) => {
		const old = OLD.map((p, i) => ({ foo: "f" + i, ...p }));
		writeJSON(path.join(dir, "old", "101.json"), reply(old));
		const child = run("make-fake-data.js", "--old", path.join(dir, "old"), "--out", path.join(dir, "fake"));
		assert.equal(child.status, 0, child.stderr);

		const rows = loadLayers(path.join(dir, "fake", "fake-api-data")).get(9001);
		assert.equal(rows[0].attributes.price, 1234);
		assert.equal(rows[1].attributes.price, "TBD");
		assert.equal(rows[0].attributes.frontage, 60);
		// `foo` holds its own name, so `foo_` gets the suffix.
		assert.equal(rows[0].attributes.foo, "f0");
		assert.equal(rows[0].attributes.foo_2, "a");
		assert.equal("foo_" in rows[0].attributes, false);

		const entry = parseLayerMap(readJSON(path.join(dir, "fake", "layer-map.json"))).get(101);
		assert.deepEqual(Object.fromEntries(entry.formats), FORMATS);
		assert.deepEqual(Object.fromEntries(entry.rename), { foo_: "foo_2", bar__2: "bar_2" });
		const idMap = parseFeatureIdMap(readJSON(path.join(dir, "fake", "feature-id-map.json"))).get(101);
		const { collection } = toLegacyFeatureCollection(rows, { ...entry, idMap });
		const result = compareLayer(reply(old), { success: true, message: "ok", data: collection });
		assert.equal(result.verdict, "SAME", JSON.stringify(result.valueMismatches));

		// Without the formats and renames the same data is not the old reply.
		const plain = toLegacyFeatureCollection(rows, { keys: entry.keys, idMap }).collection;
		assert.equal(compareLayer(reply(old), { success: true, message: "ok", data: plain }).verdict, "DIFFERS");
	});
});

test("a retired layer stays retired, and is noted when the old reply still has features", () => {
	withTempDir((dir) => {
		writeJSON(path.join(dir, "ids.json"), { 101: 9001, 103: { retired: true }, 104: { retired: true } });
		writeJSON(path.join(dir, "old", "101.json"), reply(OLD));
		writeJSON(path.join(dir, "old", "104.json"), reply(OLD));
		const args = ["--old", path.join(dir, "old"), "--layer-map-in", path.join(dir, "ids.json"), "--out", dir];
		const child = run("make-layer-map.js", ...args);
		assert.equal(child.status, 0, child.stderr);
		const map = readJSON(path.join(dir, "layer-map.json"));
		assert.deepEqual([map[103], map[104]], [{ retired: true }, { retired: true }]);
		assert.match(child.stdout, /layer 104: marked retired, but its saved old reply has 3 features/);
		assert.doesNotMatch(child.stdout, /layer 103/);
	});
});
