"use strict";

// The new-system source end to end against the fake new API: the paging
// walk, the key header, error handling and the reshaped reply.

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("http");
const util = require("util");

const { createFakeServer, listen } = require("../compare/fake-new-api");
const { fetchAllFeatures, NewApiError } = require("../newSystem/client");
const NewSystemSource = require("../newSystem");

const KEY = "fake-key-for-tests";
const ORG = 12;
const NEW_LAYER = 9001;
const OLD_LAYER = 101;

function feature(id, attributes) {
	return {
		feature_id: id,
		etag: '"v1-' + id + '"',
		layer_id: NEW_LAYER,
		name: null,
		geometry: { type: "Point", coordinates: [-100.12345678912, 40.567891234] },
		attributes: Object.assign({ mam_latitude: 40.56, mam_longitude: -100.12 }, attributes),
		valid_from: "2026-12-01T00:00:00Z",
		recorded_at: "2026-12-01T00:00:00Z",
		size_bytes: 100,
		created_at: "2026-12-01T00:00:00Z",
		updated_at: "2026-12-01T00:00:00Z",
	};
}

const ROWS = [1, 2, 3, 4, 5].map((n) =>
	feature(1000000000000 + n, { lot: String(n), price: 1000 * n })
);

async function withServer(options, fn) {
	const server = createFakeServer(
		Object.assign({ apiKey: KEY, orgId: ORG, layers: new Map([[NEW_LAYER, ROWS]]) }, options)
	);
	const url = await listen(server, 0);
	try {
		await fn(url, server);
	} finally {
		await new Promise((r) => server.close(r));
	}
}

function call(method, ...args) {
	return new Promise((resolve) => {
		NewSystemSource[method](...args, (error, result) => resolve({ error, result }));
	});
}

function setEnv(url, extra) {
	const values = Object.assign(
		{
			PUBLIC_API_BACKEND: "new",
			NEW_API_BASE_URL: url,
			NEW_API_ALLOW_HTTP: "true",
			NEW_API_ORG_ID: String(ORG),
			NEW_API_KEY: KEY,
			NEW_API_LAYER_MAP: JSON.stringify({
				[OLD_LAYER]: { layerId: NEW_LAYER, keys: ["lot", "price", "note"] },
			}),
			NEW_API_PAGE_SIZE: "",
			NEW_API_FEATURE_ID_MAP: "",
			NEW_API_VERCEL_BYPASS_SECRET: "",
			NEW_API_VERCEL_BYPASS_SECRET_FILE: "",
		},
		extra
	);
	for (const k of Object.keys(values)) process.env[k] = values[k];
	NewSystemSource.resetConfig();
}

test("walks every page by feature_id with a greaterThan cursor and stops at a short page", async () => {
	await withServer({}, async (url, server) => {
		const rows = await fetchAllFeatures({
			baseUrl: url,
			orgId: ORG,
			layerId: NEW_LAYER,
			apiKey: KEY,
			pageSize: 2,
			timeoutMs: 5000,
		});
		assert.deepEqual(
			rows.map((r) => r.feature_id),
			ROWS.map((r) => r.feature_id)
		);
		assert.deepEqual(server.stats.bodies, [
			{ sort: { key: "feature_id", direction: "asc" }, limit: 2 },
			{
				sort: { key: "feature_id", direction: "asc" },
				limit: 2,
				filters: [{ key: "feature_id", operator: "greaterThan", value: "1000000000002" }],
			},
			{
				sort: { key: "feature_id", direction: "asc" },
				limit: 2,
				filters: [{ key: "feature_id", operator: "greaterThan", value: "1000000000004" }],
			},
		]);
	});
});

test("an exact multiple of the page size costs one more (empty) page", async () => {
	await withServer({}, async (url, server) => {
		const rows = await fetchAllFeatures({
			baseUrl: url, orgId: ORG, layerId: NEW_LAYER, apiKey: KEY, pageSize: 5, timeoutMs: 5000,
		});
		assert.equal(rows.length, 5);
		assert.equal(server.stats.bodies.length, 2);
	});
});

test("a wrong key is a 401 error carrying the code, not the body", async () => {
	await withServer({}, async (url) => {
		await assert.rejects(
			fetchAllFeatures({
				baseUrl: url, orgId: ORG, layerId: NEW_LAYER, apiKey: "wrong", pageSize: 2, timeoutMs: 5000,
			}),
			(e) => e instanceof NewApiError && e.status === 401 && e.code === "unauthorized"
		);
	});
});

test("retries once on 503 search_busy", async () => {
	await withServer({ busyOnce: true }, async (url, server) => {
		const rows = await fetchAllFeatures({
			baseUrl: url, orgId: ORG, layerId: NEW_LAYER, apiKey: KEY, pageSize: 1000, timeoutMs: 5000,
		});
		assert.equal(rows.length, 5);
		assert.equal(server.stats.requests, 2);
	});
});

test("getJSONByLayerID returns the legacy layout", async () => {
	await withServer({}, async (url) => {
		setEnv(url);
		const { error, result } = await call("getJSONByLayerID", OLD_LAYER);
		assert.equal(error, false);
		assert.equal(result.type, "FeatureCollection");
		assert.equal(result.features.length, 5);
		assert.deepEqual(result.features[0], {
			type: "Feature",
			geometry: { type: "Point", coordinates: [-100.123456789, 40.567891234] },
			properties: { lot: "1", price: "1000", note: null, mamid: 1000000001 },
		});
	});
});

test("getJSONByLayerID refuses a layer outside the map without calling the API", async () => {
	await withServer({}, async (url, server) => {
		setEnv(url);
		const { error, result } = await call("getJSONByLayerID", 999);
		assert.equal(error, true);
		assert.equal(result, "Layer not found.");
		assert.equal(server.stats.requests, 0);
	});
});

test("a retired layer answers an empty list without calling the API", async () => {
	await withServer({}, async (url, server) => {
		setEnv(url, { NEW_API_LAYER_MAP: JSON.stringify({ [OLD_LAYER]: NEW_LAYER, 103: { retired: true } }) });
		const empty = { error: false, result: { type: "FeatureCollection", features: [] } };
		assert.deepEqual(await call("getJSONByLayerID", 103), empty);
		assert.deepEqual(await call("getJSONByFeatureID", 103, 1), empty);
		assert.equal(server.stats.requests, 0);
	});
});

test("a mapped layer the API refuses or cannot find is an error, never an empty list", async (t) => {
	for (const status of [401, 403, 404, 500, 503, 504]) {
		const server = http.createServer((req, res) => {
			res.writeHead(status, { "Content-Type": "application/json", "Retry-After": "1" });
			res.end("{}");
		});
		const url = await listen(server, 0);
		try {
			setEnv(url, { NEW_API_LAYER_MAP: JSON.stringify({ [OLD_LAYER]: NEW_LAYER, 103: { retired: true } }) });
			await captureConsole(t, async () => {
				assert.deepEqual(await call("getJSONByLayerID", OLD_LAYER), {
					error: true,
					result: "API Error: the layer service did not answer.",
				});
			});
		} finally {
			await new Promise((r) => server.close(r));
		}
	}
});

test("a page that fails midway fails the layer: no part of it is returned", async (t) => {
	let requests = 0;
	const server = http.createServer((req, res) => {
		requests += 1;
		res.writeHead(requests === 1 ? 200 : 500, { "Content-Type": "application/json" });
		res.end(JSON.stringify(requests === 1 ? { rows: ROWS.slice(0, 2) } : {}));
	});
	const url = await listen(server, 0);
	try {
		setEnv(url, { NEW_API_PAGE_SIZE: "2" });
		await captureConsole(t, async () => {
			const { error, result } = await call("getJSONByLayerID", OLD_LAYER);
			assert.equal(error, true);
			assert.equal(typeof result, "string");
		});
		assert.equal(requests, 2);
	} finally {
		await new Promise((r) => server.close(r));
	}
});

test("an API failure becomes a generic message with no key or URL in it", async () => {
	await withServer({}, async (url) => {
		setEnv(url, { NEW_API_KEY: "wrong-key-value" });
		const { error, result } = await call("getJSONByLayerID", OLD_LAYER);
		assert.equal(error, true);
		assert.ok(!result.includes("wrong-key-value"));
		assert.ok(!result.includes(url));
	});
});

test("the API's error text is logged only when it is a short code, always with the status", async (t) => {
	let error;
	const server = http.createServer((req, res) => {
		res.writeHead(418, { "Content-Type": "application/json" });
		res.end(JSON.stringify({ error }));
	});
	const url = await listen(server, 0);
	try {
		setEnv(url);
		for (const [sent, logged] of [
			["layer_not_found", "layer_not_found"],
			["forbidden", "forbidden"],
			["key " + KEY + " refused", "unexpected_response"],
			["mamk_0a1b2c3d", "unexpected_response"],
			["https://api.example.test/x", "unexpected_response"],
			["someone@example.test", "unexpected_response"],
			["Made Up Value", "unexpected_response"],
			["layer_not_found\nmore", "unexpected_response"],
			["a".repeat(41), "unexpected_response"],
			[{ value: "x" }, "unexpected_response"],
			[undefined, "unexpected_response"],
		]) {
			error = sent;
			let reply;
			const lines = await captureConsole(t, async () => {
				reply = await call("getJSONByLayerID", OLD_LAYER);
			});
			assert.equal(lines, "new-system API error: 418 " + logged);
			assert.deepEqual(reply, { error: true, result: "API Error: the layer service did not answer." });
		}
	} finally {
		await new Promise((r) => server.close(r));
	}
});

test("a configuration error is reported without the values", async () => {
	setEnv("https://x.test", { NEW_API_ORG_ID: "abc" });
	const { error, result } = await call("getJSONByLayerID", OLD_LAYER);
	assert.equal(error, true);
	assert.equal(result, "The layer service is not configured.");
});

test("getJSONByFeatureID maps the old mamid through the id map", async () => {
	await withServer({}, async (url) => {
		setEnv(url, {
			NEW_API_FEATURE_ID_MAP: JSON.stringify({
				[OLD_LAYER]: { "1000000000003": 31 },
			}),
		});
		const { error, result } = await call("getJSONByFeatureID", OLD_LAYER, "31");
		assert.equal(error, false);
		assert.equal(result.features.length, 1);
		assert.equal(result.features[0].properties.mamid, 31);
		assert.equal(result.features[0].properties.lot, "3");
		const missing = await call("getJSONByFeatureID", OLD_LAYER, 999);
		assert.deepEqual(missing.result, { type: "FeatureCollection", features: [] });
	});
});

test("getJSONByFeatureID finds a new feature by the mamid the listing gives it", async () => {
	await withServer({}, async (url) => {
		setEnv(url);
		const { result } = await call("getJSONByFeatureID", OLD_LAYER, 1000000005);
		assert.equal(result.features[0].properties.mamid, 1000000005);
	});
});

test("getJSONByFeatureID returns each feature exactly as the listing does", async () => {
	const rows = [
		feature(1000000000001, { lot: "1" }),
		feature(1000000000002, { lot: "2", mamid: "17" }),
		feature(1000000000003, { lot: "3", onlyHere: "x" }),
	];
	const idMaps = ["", JSON.stringify({ [OLD_LAYER]: { "1000000000001": 31 } })];
	await withServer({ layers: new Map([[NEW_LAYER, rows]]) }, async (url) => {
		for (const idMap of idMaps) {
			setEnv(url, { NEW_API_FEATURE_ID_MAP: idMap });
			const listed = (await call("getJSONByLayerID", OLD_LAYER)).result.features;
			assert.equal(listed.length, 3);
			assert.equal(listed[0].properties.onlyHere, null);
			for (const f of listed) {
				const { error, result } = await call("getJSONByFeatureID", OLD_LAYER, f.properties.mamid);
				assert.equal(error, false);
				assert.deepEqual(result.features, [f]);
			}
		}
		// 1000000000001 is listed as 31, so neither its new id nor the mamid
		// made from it is one.
		assert.deepEqual((await call("getJSONByFeatureID", OLD_LAYER, 1000000001)).result.features, []);
		const hidden = await call("getJSONByFeatureID", OLD_LAYER, 1000000000001);
		assert.deepEqual(hidden.result.features, []);
		// A `mamid` attribute finds nothing either.
		assert.deepEqual((await call("getJSONByFeatureID", OLD_LAYER, 17)).result.features, []);
	});
});

test("formats and renames reach the listing, the single feature and the JSON text", async () => {
	const rows = [
		feature(1000000000001, { price: 1234.5, frontage: 60, foo: "a" }),
		feature(1000000000002, { price: "TBD", frontage: 60.25 }),
	];
	await withServer({ layers: new Map([[NEW_LAYER, rows]]) }, async (url) => {
		setEnv(url, {
			NEW_API_LAYER_MAP: JSON.stringify({
				[OLD_LAYER]: {
					layerId: NEW_LAYER,
					keys: ["foo_", "price", "frontage"],
					formats: { price: "currency", frontage: "number" },
					rename: { foo_: "foo" },
				},
			}),
		});
		const listed = (await call("getJSONByLayerID", OLD_LAYER)).result.features;
		assert.deepEqual(
			listed.map((f) => JSON.stringify(f.properties)),
			[
				'{"foo_":"a","price":"$1,234.50","frontage":60,"mamid":1000000001}',
				'{"foo_":null,"price":"TBD","frontage":60.25,"mamid":1000000002}',
			]
		);
		for (const f of listed) {
			const { result } = await call("getJSONByFeatureID", OLD_LAYER, f.properties.mamid);
			assert.deepEqual(result.features, [f]);
		}
	});
});

const BYPASS_HEADER = "x-vercel-protection-bypass";
const BYPASS = "fake-bypass-for-tests";

function recordHeaders(server) {
	const seen = [];
	server.on("request", (req) => seen.push(req.headers));
	return seen;
}

// Runs fn and returns everything it wrote to the console.
async function captureConsole(t, fn) {
	const lines = [];
	for (const method of ["log", "info", "warn", "error", "debug"]) {
		t.mock.method(console, method, (...args) => lines.push(util.format(...args)));
	}
	await fn();
	return lines.join("\n");
}

test("the Vercel bypass header goes on every request, retries and pages included", async (t) => {
	await withServer({ busyOnce: true }, async (url, server) => {
		const seen = recordHeaders(server);
		setEnv(url, { NEW_API_VERCEL_BYPASS_SECRET: BYPASS, NEW_API_PAGE_SIZE: "2" });
		const logged = await captureConsole(t, async () => {
			assert.equal((await call("getJSONByLayerID", OLD_LAYER)).error, false);
			assert.equal((await call("getJSONByFeatureID", OLD_LAYER, 1000000000005)).error, false);
		});
		// Three pages and one 503 retry, then three pages for the single feature.
		assert.deepEqual(seen.map((h) => h[BYPASS_HEADER]), Array(7).fill(BYPASS));
		assert.ok(seen.every((h) => h.authorization === "Bearer " + KEY));
		assert.ok(!logged.includes(BYPASS));
	});
});

test("without the setting no Vercel bypass header is sent", async () => {
	await withServer({}, async (url, server) => {
		const seen = recordHeaders(server);
		setEnv(url);
		assert.equal((await call("getJSONByLayerID", OLD_LAYER)).error, false);
		assert.equal(seen.length, 1);
		assert.ok(!(BYPASS_HEADER in seen[0]));
	});
});

test("a redirect to another host is an error and is never followed", async (t) => {
	await withServer({}, async (otherUrl, other) => {
		const redirector = http.createServer((req, res) => {
			res.writeHead(307, { Location: otherUrl + req.url });
			res.end();
		});
		const url = await listen(redirector, 0);
		try {
			setEnv(url, { NEW_API_VERCEL_BYPASS_SECRET: BYPASS });
			let reply;
			const logged = await captureConsole(t, async () => {
				reply = await call("getJSONByLayerID", OLD_LAYER);
			});
			assert.equal(reply.error, true);
			assert.ok(logged.includes("307"));
			assert.equal(other.stats.requests, 0);
		} finally {
			await new Promise((r) => redirector.close(r));
		}
	});
});

test("the Vercel bypass secret is in no thrown or logged error", async (t) => {
	const closed = createFakeServer({ apiKey: KEY });
	const closedUrl = await listen(closed, 0);
	await new Promise((r) => closed.close(r));

	// Accepts the request and never answers, so the client times out.
	const silent = http.createServer(() => {});
	const silentUrl = await listen(silent, 0);

	const check = async (url, apiKey, status) => {
		let thrown;
		await assert.rejects(
			fetchAllFeatures({
				baseUrl: url,
				orgId: ORG,
				layerId: NEW_LAYER,
				apiKey: apiKey,
				vercelBypassSecret: BYPASS,
				timeoutMs: 200,
			}),
			(e) => {
				thrown = e;
				return e instanceof NewApiError && e.status === status;
			}
		);
		assert.ok(!util.inspect(thrown, { depth: null, showHidden: true }).includes(BYPASS));

		setEnv(url, {
			NEW_API_KEY: apiKey,
			NEW_API_VERCEL_BYPASS_SECRET: BYPASS,
			NEW_API_TIMEOUT_MS: "200",
		});
		let reply;
		const logged = await captureConsole(t, async () => {
			reply = await call("getJSONByLayerID", OLD_LAYER);
		});
		assert.equal(reply.error, true);
		assert.ok(!reply.result.includes(BYPASS));
		assert.notEqual(logged, "");
		assert.ok(!logged.includes(BYPASS));
	};

	try {
		await withServer({}, (url) => check(url, "wrong", 401));
		await check(closedUrl, KEY, 0);
		await check(silentUrl, KEY, 0);
	} finally {
		process.env.NEW_API_TIMEOUT_MS = "";
		silent.closeAllConnections();
		await new Promise((r) => silent.close(r));
	}
});
