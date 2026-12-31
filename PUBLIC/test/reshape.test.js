"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const {
	FEATURE_ID_FLOOR,
	MAX_MAMID,
	NEW_MAMID_START,
	toLegacyFeatureCollection,
	roundCoordinates,
	formatCurrency,
} = require("../newSystem/reshape");
const { parseFeatureIdMap } = require("../newSystem/config");

function row(featureId, attributes, geometry, extra) {
	return Object.assign(
		{
			// Small ids count from the new API's first one.
			feature_id: featureId < FEATURE_ID_FLOOR ? FEATURE_ID_FLOOR + featureId : featureId,
			layer_id: 7,
			name: null,
			geometry: geometry || { type: "Point", coordinates: [-104.1, 39.1] },
			attributes: attributes,
		},
		extra || {}
	);
}

test("wraps rows as a legacy FeatureCollection with no feature-level id", () => {
	const { collection } = toLegacyFeatureCollection([row(1000000000001, { a: "x" })]);
	assert.deepEqual(Object.keys(collection), ["type", "features"]);
	assert.equal(collection.type, "FeatureCollection");
	const f = collection.features[0];
	assert.deepEqual(Object.keys(f), ["type", "geometry", "properties"]);
	assert.equal(f.type, "Feature");
	assert.equal("id" in f, false);
});

test("strips the inlined mam_* intrinsics but keeps other keys", () => {
	const { collection } = toLegacyFeatureCollection([
		row(1, {
			lot: "5",
			mam_area: 812.5,
			mam_perimeter: 120.1,
			mam_latitude: 39,
			mam_longitude: -104,
			mam_length: 3,
			mam_custom: "kept",
		}),
	]);
	assert.deepEqual(collection.features[0].properties, {
		lot: "5",
		mam_custom: "kept",
		mamid: 1000000001,
	});
});

test("gives every feature every key, blanks as null, in the configured order, mamid last", () => {
	const { collection, stats } = toLegacyFeatureCollection(
		[row(2, { b: "2", a: "1" }), row(3, { c: "3" })],
		{ keys: ["a", "b", "c"] }
	);
	assert.deepEqual(Object.keys(collection.features[0].properties), ["a", "b", "c", "mamid"]);
	assert.deepEqual(collection.features[1].properties, { a: null, b: null, c: "3", mamid: 1000000003 });
	assert.deepEqual(stats.extraKeys, []);
});

test("keeps keys outside the configured list (after it) and reports them", () => {
	const { collection, stats } = toLegacyFeatureCollection([row(2, { a: "1", z: "9" })], {
		keys: ["a"],
	});
	assert.deepEqual(Object.keys(collection.features[0].properties), ["a", "z", "mamid"]);
	assert.deepEqual(stats.extraKeys, ["z"]);
});

test("without a key list, fills the union of keys in first-seen order", () => {
	const { collection } = toLegacyFeatureCollection([row(1, { a: "1" }), row(2, { b: "2" })]);
	assert.deepEqual(collection.features[0].properties, { a: "1", b: null, mamid: 1000000001 });
	assert.deepEqual(collection.features[1].properties, { a: null, b: "2", mamid: 1000000002 });
});

test("turns typed values back into the legacy strings", () => {
	const { collection } = toLegacyFeatureCollection([
		row(1, { n: 123456, d: 2.5, t: true, o: { x: 1 }, s: "a", e: "", z: null }),
	]);
	assert.deepEqual(collection.features[0].properties, {
		n: "123456",
		d: "2.5",
		t: "true",
		o: '{"x":1}',
		s: "a",
		e: "",
		z: null,
		mamid: 1000000001,
	});
});

test("can leave values typed when stringifying is off", () => {
	const { collection } = toLegacyFeatureCollection([row(1, { n: 5 })], {
		stringifyValues: false,
	});
	assert.equal(collection.features[0].properties.n, 5);
});

test("mamid comes from the id map, else from the feature_id, never from an attribute", () => {
	const idMap = { toMamid: new Map([[1000000000001, 31]]) };
	const { collection, stats } = toLegacyFeatureCollection(
		[
			row(1000000000001, { a: "1", mamid: 18 }),
			row(1000000000002, { mamid: "17", a: "2" }),
			row(1000000000003, { a: "3" }),
		],
		{ idMap: idMap, keys: ["mamid", "a"] }
	);
	// The attribute is not output beside the number, in its place, or earlier.
	assert.deepEqual(
		collection.features.map((f) => JSON.stringify(f.properties)),
		['{"a":"1","mamid":31}', '{"a":"2","mamid":1000000002}', '{"a":"3","mamid":1000000003}']
	);
	assert.deepEqual(stats.mamidFrom, { idMap: 1, featureId: 2 });
});

test("a new feature's mamid fits 32 bits, is unique, and never changes", () => {
	const mamidsOf = (ids) => properties(ids.map((id) => row(id, {}))).map((p) => p.mamid);
	const room = MAX_MAMID - NEW_MAMID_START;
	assert.equal(MAX_MAMID, 2 ** 31 - 1);
	assert.deepEqual(mamidsOf([FEATURE_ID_FLOOR, FEATURE_ID_FLOOR + 1, FEATURE_ID_FLOOR + room]), [
		NEW_MAMID_START,
		NEW_MAMID_START + 1,
		MAX_MAMID,
	]);
	// The same feature alone, or among others, answers to the same number.
	assert.deepEqual(mamidsOf([FEATURE_ID_FLOOR + 1]), [NEW_MAMID_START + 1]);
	// Out of room is an error, never a shortened number.
	assert.throws(() => mamidsOf([FEATURE_ID_FLOOR + room + 1]), /32-bit mamid/);
});

test("deleting any feature leaves every other mamid unchanged", () => {
	const idMap = { toMamid: new Map([[FEATURE_ID_FLOOR + 1, 31], [FEATURE_ID_FLOOR + 2, 17]]) };
	// Copies that carry the same attribute, one of them with a mapped number.
	const rows = [row(1, {}), row(2, {}), row(3, { mamid: "17" }), row(4, { mamid: "5" }), row(5, { mamid: "5" })];
	for (const options of [{}, { idMap }]) {
		const all = properties(rows, options).map((p) => p.mamid);
		assert.equal(new Set(all).size, rows.length);
		rows.forEach((_, gone) => {
			const others = (list) => list.filter((_, i) => i !== gone);
			assert.deepEqual(properties(others(rows), options).map((p) => p.mamid), others(all));
		});
	}
});

test("a new number never meets one the id map may hold", () => {
	const map = (mamid) => parseFeatureIdMap({ 101: { [FEATURE_ID_FLOOR + 1]: mamid } }).get(101);
	// The highest number the map takes, beside the lowest new one.
	const rows = [row(FEATURE_ID_FLOOR, {}), row(FEATURE_ID_FLOOR + 1, {})];
	assert.deepEqual(properties(rows, { idMap: map(NEW_MAMID_START - 1) }).map((p) => p.mamid), [
		NEW_MAMID_START,
		NEW_MAMID_START - 1,
	]);
	assert.throws(() => map(NEW_MAMID_START), /not a whole number below/);
});

test("refuses a feature_id JavaScript cannot hold exactly", () => {
	assert.throws(() => toLegacyFeatureCollection([row(2 ** 53 + 2, {})]), /safe integer/);
});

test("rounds coordinates to 9 decimals by default, for every geometry type", () => {
	const poly = {
		type: "MultiPolygon",
		coordinates: [[[[-100.1234567891234, 40.5678912344999], [1e-12, -1e-12]]]],
	};
	const { collection } = toLegacyFeatureCollection([row(1, {}, poly)]);
	assert.deepEqual(collection.features[0].geometry, {
		type: "MultiPolygon",
		coordinates: [[[[-100.123456789, 40.567891234], [0, 0]]]],
	});
	const gc = {
		type: "GeometryCollection",
		geometries: [{ type: "Point", coordinates: [1.0000000004, 2] }],
	};
	const out = toLegacyFeatureCollection([row(1, {}, gc)]).collection.features[0].geometry;
	assert.deepEqual(out, {
		type: "GeometryCollection",
		geometries: [{ type: "Point", coordinates: [1, 2] }],
	});
	assert.deepEqual(roundCoordinates([1.23456, 2], 2), [1.23, 2]);
});

test("uses the core name column only for a configured `name` key the attributes lack", () => {
	const { collection, stats } = toLegacyFeatureCollection(
		[row(1, {}, null, { name: "Lot 5" }), row(2, { name: "Own" }, null, { name: "Core" })],
		{ keys: ["name"] }
	);
	assert.equal(collection.features[0].properties.name, "Lot 5");
	assert.equal(collection.features[1].properties.name, "Own");
	assert.equal(stats.nameFromCoreColumn, 1);
});

test("treats __proto__ and constructor as ordinary attribute names", () => {
	const { collection } = toLegacyFeatureCollection(
		[row(1, JSON.parse('{"__proto__": "p", "a": "1"}')), row(2, { a: "2" })],
		{ keys: ["a", "constructor"] }
	);
	assert.deepEqual(
		collection.features.map((f) => JSON.stringify(f.properties)),
		[
			'{"a":"1","constructor":null,"__proto__":"p","mamid":1000000001}',
			'{"a":"2","constructor":null,"__proto__":null,"mamid":1000000002}',
		]
	);
});

function properties(rows, options) {
	return toLegacyFeatureCollection(rows, options).collection.features.map((f) => f.properties);
}

test("currency: dollars, thousands and two decimals, minus before the dollar sign", () => {
	for (const [number, text] of [
		[1234, "$1,234.00"],
		[0, "$0.00"],
		[-0, "$0.00"],
		[12.5, "$12.50"],
		[999.99, "$999.99"],
		[1234567, "$1,234,567.00"],
		[-5, "-$5.00"],
		[-1234.5, "-$1,234.50"],
	]) {
		assert.equal(formatCurrency(number), text);
	}
	assert.equal(formatCurrency(1.005), null);
	assert.equal(formatCurrency(1e21), null);
});

test("a currency field keeps null and values that are not amounts as they are", () => {
	const values = [1234, null, undefined, "TBD", "", "$1,234", "55", 1.005, true];
	const rows = values.map((v, i) => row(i + 1, v === undefined ? {} : { price: v, other: 1234 }));
	const out = properties(rows, { keys: ["price", "other"], formats: new Map([["price", "currency"]]) });
	assert.deepEqual(
		out.map((p) => p.price),
		["$1,234.00", null, null, "TBD", "", "$1,234", "55", "1.005", "true"]
	);
	// Undeclared fields are plain text, as before.
	assert.equal(out[0].other, "1234");
});

test("a number field stays a JSON number; what is not a number is unchanged", () => {
	const values = [12, 0.5, "12", "-1.25", null, "007", "n/a", "", "9007199254740993", "1e-400", "-0.1E-400", "0", "0e5", "60"];
	const out = properties(values.map((v, i) => row(i + 1, { n: v })), {
		keys: ["n"],
		formats: new Map([["n", "number"]]),
	});
	assert.deepEqual(
		out.map((p) => p.n),
		[12, 0.5, 12, -1.25, null, "007", "n/a", "", "9007199254740993", "1e-400", "-0.1E-400", 0, 0, 60]
	);
});

test("a renamed field is output under its old name and place, formatted, once", () => {
	const options = {
		keys: ["a", "foo_", "b", "bar__2"],
		formats: new Map([["foo_", "currency"]]),
		rename: new Map([["foo_", "foo"], ["bar__2", "bar_2"]]),
	};
	const rows = [row(1, { b: "2", foo: 1500, bar_2: "x", a: "1" }), row(2, { a: "3", foo_: null })];
	const { collection, stats } = toLegacyFeatureCollection(rows, options);
	assert.deepEqual(
		collection.features.map((f) => JSON.stringify(f.properties)),
		[
			'{"a":"1","foo_":"$1,500.00","b":"2","bar__2":"x","mamid":1000000001}',
			'{"a":"3","foo_":null,"b":null,"bar__2":null,"mamid":1000000002}',
		]
	);
	assert.deepEqual(stats.extraKeys, []);
	assert.deepEqual(stats.renamesDropped, []);
	// Without a key list too.
	assert.deepEqual(properties([row(1, { foo: "x" })], { rename: options.rename }), [{ foo_: "x", mamid: 1000000001 }]);
});

test("a blank old name never hides the renamed value, whichever comes first", () => {
	const options = { keys: ["foo_"], rename: new Map([["foo_", "foo"]]) };
	for (const attributes of [{ foo_: null, foo: "x" }, { foo: "x", foo_: null }]) {
		assert.deepEqual(properties([row(1, attributes)], options), [{ foo_: "x", mamid: 1000000001 }]);
	}
});

test("when the old and new names both hold values, each keeps its own and it is reported", () => {
	const { collection, stats } = toLegacyFeatureCollection(
		[row(1, { foo_: "old", foo: "new" }), row(2, { foo: "only new" })],
		{ keys: ["foo_", "a"], rename: new Map([["foo_", "foo"]]) }
	);
	assert.deepEqual(
		collection.features.map((f) => f.properties),
		[
			{ foo_: "old", a: null, foo: "new", mamid: 1000000001 },
			{ foo_: null, a: null, foo: "only new", mamid: 1000000002 },
		]
	);
	assert.deepEqual(stats.renamesDropped, ["foo_"]);
	assert.deepEqual(stats.extraKeys, ["foo"]);
});

test("follows a chain of renames, and loses nothing when it does not hold", () => {
	const options = { keys: ["foo_", "foo"], rename: new Map([["foo_", "foo"], ["foo", "foo_2"]]) };
	assert.deepEqual(properties([row(1, { foo: "1", foo_2: "2" })], options), [
		{ foo_: "1", foo: "2", mamid: 1000000001 },
	]);
	assert.deepEqual(properties([row(1, { foo_: "0", foo: "1", foo_2: "2" })], options), [
		{ foo_: "0", foo: "1", foo_2: "2", mamid: 1000000001 },
	]);
});
