"use strict";

// A stand-in for the new MyAssetMap API's feature search, built from its
// documented contract (myassetmap-api docs/api-guide/features-search.md and
// the OpenAPI spec's FeatureSearchRequest / FeatureSearchResponse / Feature),
// with the key authentication MAM-2084 PR 2 plans (Authorization: Bearer).
//
// It serves only:
//   POST /api/orgs/{org_id}/layers/{layer_id}/features/search
// with the subset of the request model this Lambda sends:
//   sort: feature_id asc|desc (or none); limit 0..1000 (default 100);
//   offset 0..100000; filters on feature_id: equals, greaterThan, in.
// Anything else is `400 invalid_filter`, as the real route fails closed.
//
// Data: a directory of `<new layer id>.json` files, each a JSON array of
// Feature objects (feature_id, layer_id, geometry, attributes, ...).
//
// Run:  FAKE_API_KEY=... node compare/fake-new-api.js --data <dir> [--port 0] [--org 1]
// It prints only the URL it listens on.

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const readJSON = require("./read-json");

const MAX_LIMIT = 1000;
const MAX_OFFSET = 100000;
const TOTAL_CAP = 100000;

function sendJSON(res, status, body, headers) {
	const text = JSON.stringify(body);
	res.writeHead(
		status,
		Object.assign(
			{ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) },
			headers || {}
		)
	);
	res.end(text);
}

function sameSecret(a, b) {
	const ha = crypto.createHash("sha256").update(String(a)).digest();
	const hb = crypto.createHash("sha256").update(String(b)).digest();
	return crypto.timingSafeEqual(ha, hb);
}

function loadLayers(dataDir) {
	const layers = new Map();
	if (!dataDir) return layers;
	for (const file of fs.readdirSync(dataDir)) {
		const m = /^([0-9]+)\.json$/.exec(file);
		if (!m) continue;
		const rows = readJSON(path.join(dataDir, file));
		layers.set(Number(m[1]), rows.slice().sort((a, b) => a.feature_id - b.feature_id));
	}
	return layers;
}

function operandInt(value) {
	if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) return value;
	if (typeof value === "string" && /^[0-9]+$/.test(value)) {
		const n = Number(value);
		if (Number.isSafeInteger(n)) return n;
	}
	return null;
}

function applyFilters(rows, filters) {
	if (filters === undefined) return rows;
	if (!Array.isArray(filters) || filters.length > 20) throw new Error("filters");
	let out = rows;
	filters.forEach((f, i) => {
		if (!f || f.key !== "feature_id") {
			throw new Error("filters[" + i + "]: only feature_id is supported by the fake");
		}
		if (f.operator === "equals" || f.operator === "greaterThan") {
			const v = operandInt(f.value);
			if (v === null) throw new Error("filters[" + i + "]: bad operand");
			out =
				f.operator === "equals"
					? out.filter((r) => r.feature_id === v)
					: out.filter((r) => r.feature_id > v);
		} else if (f.operator === "in") {
			if (!Array.isArray(f.values) || f.values.length > 1000) {
				throw new Error("filters[" + i + "]: bad values");
			}
			const set = new Set(
				f.values.map((v) => {
					const n = operandInt(v);
					if (n === null) throw new Error("filters[" + i + "]: bad operand");
					return n;
				})
			);
			out = out.filter((r) => set.has(r.feature_id));
		} else {
			throw new Error("filters[" + i + "]: operator not supported by the fake");
		}
	});
	return out;
}

function search(rows, body) {
	if (body === null || typeof body !== "object" || Array.isArray(body)) {
		throw new Error("body");
	}
	const limit = body.limit === undefined ? 100 : body.limit;
	const offset = body.offset === undefined ? 0 : body.offset;
	if (!Number.isInteger(limit) || limit < 0 || limit > MAX_LIMIT) throw new Error("limit");
	if (!Number.isInteger(offset) || offset < 0 || offset > MAX_OFFSET) throw new Error("offset");
	let matched = applyFilters(rows, body.filters);
	if (body.sort !== undefined) {
		if (!body.sort || body.sort.key !== "feature_id") throw new Error("sort key");
		if (body.sort.direction === "desc") matched = matched.slice().reverse();
		else if (body.sort.direction !== "asc" && body.sort.direction !== undefined) {
			throw new Error("sort direction");
		}
	}
	return {
		rows: matched.slice(offset, offset + limit),
		total: Math.min(matched.length, TOTAL_CAP),
		total_capped: matched.length > TOTAL_CAP,
		limit: limit,
		offset: offset,
	};
}

// options: { apiKey, orgId, dataDir | layers (Map), busyOnce?: boolean }
function createFakeServer(options) {
	if (!options || !options.apiKey) throw new Error("createFakeServer needs apiKey");
	const layers = options.layers || loadLayers(options.dataDir);
	const orgId = options.orgId || 1;
	const stats = { requests: 0, bodies: [] };
	let busyLeft = options.busyOnce ? 1 : 0;

	const server = http.createServer((req, res) => {
		stats.requests += 1;
		const m = /^\/api\/orgs\/([^/]+)\/layers\/([^/]+)\/features\/search$/.exec(
			req.url.split("?")[0]
		);
		if (!m) return sendJSON(res, 404, { error: "not_found" });
		if (req.method !== "POST") return sendJSON(res, 405, { error: "method_not_allowed" });

		const auth = req.headers.authorization || "";
		const bearer = /^Bearer (.+)$/.exec(auth);
		if (!bearer || !sameSecret(bearer[1], options.apiKey)) {
			return sendJSON(res, 401, { error: "unauthorized" });
		}
		if (!/^[1-9][0-9]*$/.test(m[1]) || !/^[1-9][0-9]*$/.test(m[2])) {
			return sendJSON(res, 400, { error: "bad_path_param" });
		}
		if (Number(m[1]) !== orgId) return sendJSON(res, 403, { error: "wrong_org" });
		const rows = layers.get(Number(m[2]));
		if (!rows) return sendJSON(res, 404, { error: "layer_not_found" });

		const chunks = [];
		req.on("data", (c) => chunks.push(c));
		req.on("end", () => {
			let body;
			try {
				body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
			} catch (e) {
				return sendJSON(res, 400, { error: "bad_json" });
			}
			stats.bodies.push(body);
			if (busyLeft > 0) {
				busyLeft -= 1;
				return sendJSON(
					res,
					503,
					{ error: "search_busy", detail: "Too many large-layer reads are running; retry shortly." },
					{ "Retry-After": "0" }
				);
			}
			try {
				return sendJSON(res, 200, search(rows, body));
			} catch (e) {
				return sendJSON(res, 400, { error: "invalid_filter", detail: e.message });
			}
		});
	});
	server.stats = stats;
	return server;
}

function listen(server, port) {
	return new Promise((resolve) => {
		server.listen(port || 0, "127.0.0.1", () => {
			resolve("http://127.0.0.1:" + server.address().port);
		});
	});
}

module.exports = { createFakeServer, listen, search, loadLayers };

if (require.main === module) {
	const args = process.argv.slice(2);
	const arg = (name, fallback) => {
		const i = args.indexOf(name);
		return i === -1 ? fallback : args[i + 1];
	};
	const apiKey = process.env.FAKE_API_KEY;
	if (!apiKey) {
		console.error("Set FAKE_API_KEY.");
		process.exit(2);
	}
	const server = createFakeServer({
		apiKey: apiKey,
		orgId: Number(arg("--org", "1")),
		dataDir: arg("--data", null),
	});
	listen(server, Number(arg("--port", "0"))).then((url) => {
		console.log(url);
	});
	const stop = () => server.close(() => process.exit(0));
	process.on("SIGINT", stop);
	process.on("SIGTERM", stop);
}
