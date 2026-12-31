"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
	readBackend,
	isNewBackend,
	readNewConfig,
	ConfigError,
} = require("../newSystem/config");

const FAKE_KEY = "test-key-not-a-secret";

function env(extra) {
	return Object.assign(
		{
			PUBLIC_API_BACKEND: "new",
			NEW_API_BASE_URL: "https://api.example.test/",
			NEW_API_ORG_ID: "12",
			NEW_API_KEY: FAKE_KEY,
			NEW_API_LAYER_MAP: '{"101": 9001, "102": {"layerId": 9002, "keys": ["a", "b"]}}',
		},
		extra
	);
}

test("defaults to the old backend", () => {
	assert.equal(readBackend({}), "old");
	assert.equal(isNewBackend({}), false);
	assert.equal(isNewBackend({ PUBLIC_API_BACKEND: " NEW " }), true);
});

test("refuses an unknown backend without echoing it", () => {
	assert.throws(
		() => readBackend({ PUBLIC_API_BACKEND: "neww" }),
		(e) => e instanceof ConfigError && !e.message.includes("neww")
	);
});

test("reads a full new-backend configuration", () => {
	const c = readNewConfig(env());
	assert.equal(c.baseUrl, "https://api.example.test");
	assert.equal(c.orgId, 12);
	assert.equal(c.apiKey, FAKE_KEY);
	assert.deepEqual(c.layerMap.get(101), { layerId: 9001, keys: null, formats: null, rename: null });
	assert.deepEqual(c.layerMap.get(102), { layerId: 9002, keys: ["a", "b"], formats: null, rename: null });
	assert.equal(c.featureIdMap, null);
	assert.equal(c.pageSize, 1000);
	assert.equal(c.coordinateDecimals, 9);
	assert.equal(c.stringifyValues, true);
});

test("each required variable is named when missing, and its value is never echoed", () => {
	for (const name of ["NEW_API_BASE_URL", "NEW_API_ORG_ID", "NEW_API_KEY"]) {
		assert.throws(() => readNewConfig(env({ [name]: "" })), new RegExp(name));
	}
	assert.throws(
		() => readNewConfig(env({ NEW_API_LAYER_MAP: "" })),
		/NEW_API_LAYER_MAP/
	);
	assert.throws(
		() => readNewConfig(env({ NEW_API_LAYER_MAP: "{not json" })),
		(e) => e instanceof ConfigError && !e.message.includes("not json")
	);
});

test("the Vercel bypass secret is optional and read from the variable or a file", () => {
	assert.equal(readNewConfig(env()).vercelBypassSecret, null);
	assert.equal(
		readNewConfig(env({ NEW_API_VERCEL_BYPASS_SECRET: " " })).vercelBypassSecret,
		null
	);
	assert.equal(
		readNewConfig(env({ NEW_API_VERCEL_BYPASS_SECRET: "fake-bypass" })).vercelBypassSecret,
		"fake-bypass"
	);
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-config-"));
	try {
		fs.writeFileSync(path.join(dir, "bypass"), "fake-from-file\n");
		fs.writeFileSync(path.join(dir, "empty"), "\n");
		const read = (extra) => readNewConfig(env(extra), dir).vercelBypassSecret;
		assert.equal(read({ NEW_API_VERCEL_BYPASS_SECRET_FILE: "bypass" }), "fake-from-file");
		assert.throws(
			() => read({ NEW_API_VERCEL_BYPASS_SECRET_FILE: "empty" }),
			/NEW_API_VERCEL_BYPASS_SECRET_FILE is empty/
		);
		assert.throws(
			() => read({ NEW_API_VERCEL_BYPASS_SECRET_FILE: "missing" }),
			/NEW_API_VERCEL_BYPASS_SECRET_FILE could not be read/
		);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
});

test("a Vercel bypass secret a header cannot carry is refused without echoing it", () => {
	assert.throws(
		() => readNewConfig(env({ NEW_API_VERCEL_BYPASS_SECRET: "fake\nbypass" })),
		(e) =>
			e instanceof ConfigError &&
			e.message.includes("NEW_API_VERCEL_BYPASS_SECRET") &&
			!e.message.includes("bypass")
	);
});

test("insists on https unless http is allowed for a local fake", () => {
	assert.throws(
		() => readNewConfig(env({ NEW_API_BASE_URL: "http://127.0.0.1:1" })),
		/https/
	);
	const c = readNewConfig(
		env({ NEW_API_BASE_URL: "http://127.0.0.1:1", NEW_API_ALLOW_HTTP: "true" })
	);
	assert.equal(c.baseUrl, "http://127.0.0.1:1");
});

test("validates numbers and ranges", () => {
	assert.throws(() => readNewConfig(env({ NEW_API_ORG_ID: "0" })), /NEW_API_ORG_ID/);
	assert.throws(() => readNewConfig(env({ NEW_API_PAGE_SIZE: "1001" })), /NEW_API_PAGE_SIZE/);
	assert.throws(
		() => readNewConfig(env({ NEW_API_LAYER_MAP: '{"x": 1}' })),
		/Layer map key/
	);
	assert.throws(
		() => readNewConfig(env({ NEW_API_LAYER_MAP: '{"1": {"layerId": 2, "keys": [1]}}' })),
		/keys for layer 1/
	);
	assert.equal(readNewConfig(env({ NEW_API_PAGE_SIZE: "2" })).pageSize, 2);
});

test("reads the layer map and the feature id map from files", () => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-config-"));
	try {
		fs.writeFileSync(path.join(dir, "layers.json"), '{"5": 50}');
		fs.writeFileSync(
			path.join(dir, "ids.json"),
			'{"5": {"1000000000001": 31, "1000000000002": 32}}'
		);
		const c = readNewConfig(
			env({
				NEW_API_LAYER_MAP: "",
				NEW_API_LAYER_MAP_FILE: "layers.json",
				NEW_API_FEATURE_ID_MAP_FILE: "ids.json",
			}),
			dir
		);
		assert.deepEqual(c.layerMap.get(5), { layerId: 50, keys: null, formats: null, rename: null });
		const ids = c.featureIdMap.get(5);
		assert.equal(ids.toMamid.get(1000000000001), 31);
		assert.equal(ids.toFeatureId.get(32), 1000000000002);
	} finally {
		fs.rmSync(dir, { recursive: true });
	}
});

test("refuses an id map that gives one mamid to two features", () => {
	assert.throws(
		() =>
			readNewConfig(
				env({ NEW_API_FEATURE_ID_MAP: '{"101": {"1": 7, "2": 7}}' })
			),
		/repeats a mamid/
	);
});

test("refuses ids that repeat once whitespace is trimmed", () => {
	assert.throws(
		() => readNewConfig(env({ NEW_API_LAYER_MAP: '{"101": 1, " 101": 2}' })),
		/layer map repeats layer 101/
	);
	assert.throws(
		() => readNewConfig(env({ NEW_API_FEATURE_ID_MAP: '{"101": {"1": 7}, " 101": {"2": 8}}' })),
		/feature id map repeats layer 101/
	);
	assert.throws(
		() => readNewConfig(env({ NEW_API_FEATURE_ID_MAP: '{"101": {"1": 7, " 1": 8}}' })),
		/repeats a feature id/
	);
	assert.equal(readNewConfig(env({ NEW_API_LAYER_MAP: '{" 5 ": 50}' })).layerMap.get(5).layerId, 50);
});

function readEntry(entry) {
	return readNewConfig(env({ NEW_API_LAYER_MAP: JSON.stringify({ 1: entry }) })).layerMap.get(1);
}

test("reads formats and renames, keyed by the old name", () => {
	const entry = readEntry({
		layerId: 2,
		keys: ["id", "price", "foo_", "foo"],
		formats: { id: "number", price: "currency", foo_: "number" },
		rename: { foo_: "foo", foo: "foo_2" },
	});
	assert.deepEqual([...entry.formats], [["id", "number"], ["price", "currency"], ["foo_", "number"]]);
	assert.deepEqual([...entry.rename], [["foo_", "foo"], ["foo", "foo_2"]]);

	// Without a key list the names cannot be checked against it.
	assert.deepEqual([...readEntry({ layerId: 2, formats: { a: "number" } }).formats], [["a", "number"]]);
	assert.equal(readEntry({ layerId: 2, formats: {}, rename: {} }).formats, null);
});

test("refuses a wrong format or rename, naming the layer and field but not the value", () => {
	const keys = ["a", "b", "foo"];
	const cases = [
		[{ formats: { a: "secret-looking" } }, /formats for layer 1, field "a": must be one of currency, number/],
		[{ formats: { z: "number" } }, /formats for layer 1, field "z": not in the layer's keys/],
		[{ formats: { mamid: "number" } }, /field "mamid": this name cannot be configured/],
		[{ formats: ["a"] }, /formats for layer 1 must be an object/],
		[{ rename: "secret-looking" }, /rename for layer 1 must be an object/],
		[{ rename: { a: 5 } }, /rename for layer 1, field "a": the new name must be text/],
		[{ rename: { a: "a" } }, /field "a": the new name is the same/],
		[{ rename: { a: "mamid" } }, /field "a": the new name is reserved/],
		[{ rename: { a: "mam_area" } }, /field "a": the new name is reserved/],
		[{ rename: { z: "y" } }, /field "z": not in the layer's keys/],
		[{ rename: { a: "x", b: "x" } }, /field "b": another field already takes the same new name/],
		[{ rename: { a: "foo" } }, /field "a": the new name is also an old field/],
		[{ renames: { a: "x" } }, /entry for 1 has an unknown setting "renames"/],
	];
	for (const [extra, message] of cases) {
		assert.throws(
			() => readEntry(Object.assign({ layerId: 2, keys }, extra)),
			(e) => e instanceof ConfigError && message.test(e.message) && !e.message.includes("secret-looking"),
			JSON.stringify(extra)
		);
	}
});

test("a retired layer has no other setting", () => {
	assert.deepEqual(readEntry({ retired: true }), { retired: true });
	for (const entry of [{ retired: false }, { retired: "yes" }, { retired: true, layerId: 2 }]) {
		assert.throws(() => readEntry(entry), /entry for 1: "retired" must be true and the only setting/);
	}
});

test("refuses an id map mamid outside the old features' range", () => {
	const read = (mamid) =>
		readNewConfig(env({ NEW_API_FEATURE_ID_MAP: JSON.stringify({ 101: { 1000000000001: mamid } }) }));
	for (const mamid of [1000000000, 2147483648, -1, 1.5, "x", "", null, true]) {
		assert.throws(
			() => read(mamid),
			(e) => e instanceof ConfigError && /layer 101 has a mamid that is not a whole number below/.test(e.message),
			JSON.stringify(mamid)
		);
	}
	assert.equal(read("31").featureIdMap.get(101).toMamid.get(1000000000001), 31);
	assert.equal(read(999999999).featureIdMap.get(101).toMamid.get(1000000000001), 999999999);
});
