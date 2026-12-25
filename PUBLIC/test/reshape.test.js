"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const { toLegacyFeatureCollection, roundCoordinates } = require("../newSystem/reshape");

function row(featureId, attributes, geometry, extra) {
	return Object.assign(
		{
			feature_id: featureId,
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
		mamid: 1,
	});
});

test("gives every feature every key, blanks as null, in the configured order, mamid last", () => {
	const { collection, stats } = toLegacyFeatureCollection(
		[row(2, { b: "2", a: "1" }), row(3, { c: "3" })],
		{ keys: ["a", "b", "c"] }
	);
	assert.deepEqual(Object.keys(collection.features[0].properties), ["a", "b", "c", "mamid"]);
	assert.deepEqual(collection.features[1].properties, { a: null, b: null, c: "3", mamid: 3 });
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
	assert.deepEqual(collection.features[0].properties, { a: "1", b: null, mamid: 1 });
	assert.deepEqual(collection.features[1].properties, { a: null, b: "2", mamid: 2 });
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
		mamid: 1,
	});
});

test("can leave values typed when stringifying is off", () => {
	const { collection } = toLegacyFeatureCollection([row(1, { n: 5 })], {
		stringifyValues: false,
	});
	assert.equal(collection.features[0].properties.n, 5);
});

test("mamid comes from the id map, then a mamid attribute, then the feature_id", () => {
	const idMap = { toMamid: new Map([[1000000000001, 31]]) };
	const { collection, stats } = toLegacyFeatureCollection(
		[
			row(1000000000001, { a: "1" }),
			row(1000000000002, { a: "2", mamid: "17" }),
			row(1000000000003, { a: "3" }),
		],
		{ idMap: idMap }
	);
	assert.deepEqual(
		collection.features.map((f) => f.properties.mamid),
		[31, 17, 1000000000003]
	);
	assert.deepEqual(stats.mamidFrom, { idMap: 1, attribute: 1, featureId: 1 });
	// A mamid attribute never shows up twice or out of place.
	assert.deepEqual(Object.keys(collection.features[1].properties), ["a", "mamid"]);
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
			'{"a":"1","constructor":null,"__proto__":"p","mamid":1}',
			'{"a":"2","constructor":null,"__proto__":null,"mamid":2}',
		]
	);
});
