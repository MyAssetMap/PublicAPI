"use strict";

// Builds data for the fake new API from saved OLD replies, applying what the
// legacy migration does to a layer (myassetmap-api
// docs/architecture/legacy-migration/mapping-spec.md, "Features / attributes"):
//
//   - each feature gets a fresh int64 feature_id (identity >= 1e12); the
//     legacy `mamid` is not kept on the feature (staging only);
//   - legacy columns become the `attributes` object; a null column is left
//     out (the harder case for the reshaper);
//   - number-like text becomes a JSON number on keys whose every value is a
//     plain number (the migration's number/currency conversion and its
//     "infer number where safe" for text columns);
//   - geometry is 2D GeoJSON at full precision (a tiny offset is added below
//     the legacy 9-decimal precision, so rounding is exercised);
//   - the search inlines `mam_*` intrinsics into attributes.
//
// It also writes the layer map (old -> new id, with the old reply's key
// order) and the old-to-new feature id map, in the formats the Lambda reads.
// With --keys-only and --layer-map-in, it only captures the key lists from
// real old replies into a layer map, for use against a real API.
//
//   node compare/make-fake-data.js --old <dir of old replies> --out <dir>
//        [--first-layer-id 9001] [--layers 101,102] [--currency]
//   node compare/make-fake-data.js --old <dir> --keys-only --layer-map-in <file> --out <dir>

const fs = require("fs");
const path = require("path");

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i === -1 ? fallback : process.argv[i + 1];
}

const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;
// --currency: also treat "$1,234.00"-style text as a number/currency value,
// as the migration's MAM-1060 conversion does for number and currency
// definitions (strip "$", "," and spaces; the JSON number keeps no trailing
// zeros once parsed).
const CURRENCY = /^\s*\$?\s*-?[0-9][0-9,]*(\.[0-9]+)?\s*$/;
const currency = process.argv.includes("--currency");

function toNumber(v) {
	return Number(currency ? v.replace(/[$,\s]/g, "") : v);
}

function numericKeys(features) {
	const candidates = new Map();
	for (const f of features) {
		for (const [k, v] of Object.entries(f.properties || {})) {
			if (k === "mamid") continue;
			if (!candidates.has(k)) candidates.set(k, true);
			if (v === null) continue;
			if (typeof v === "number") continue;
			const pattern = currency ? CURRENCY : NUMBER;
			if (typeof v !== "string" || !pattern.test(v) || (v.length > 1 && v.startsWith("0") && !v.startsWith("0."))) {
				candidates.set(k, false);
			}
		}
	}
	return new Set([...candidates].filter(([, ok]) => ok).map(([k]) => k));
}

function offsetCoords(c) {
	if (typeof c === "number") return c + 3e-12;
	return Array.isArray(c) ? c.map(offsetCoords) : c;
}

function intrinsics(geometry) {
	const t = geometry && geometry.type;
	if (t === "Point" || t === "MultiPoint") return { mam_latitude: 39.7, mam_longitude: -104.7 };
	if (t === "LineString" || t === "MultiLineString") return { mam_length: 123.4 };
	if (t === "Polygon" || t === "MultiPolygon") return { mam_area: 812.25, mam_perimeter: 120.5 };
	return {};
}

function keyOrder(features) {
	const order = [];
	const seen = new Set();
	for (const f of features) {
		for (const k of Object.keys(f.properties || {})) {
			if (k === "mamid" || seen.has(k)) continue;
			seen.add(k);
			order.push(k);
		}
	}
	return order;
}

function main() {
	const oldDir = path.resolve(arg("--old"));
	const outDir = path.resolve(arg("--out"));
	const only = arg("--layers", null);
	const files = fs
		.readdirSync(oldDir)
		.filter((f) => /^[0-9]+\.json$/.test(f))
		.map((f) => Number(f.replace(".json", "")))
		.filter((id) => !only || only.split(",").map(Number).includes(id))
		.sort((a, b) => a - b);

	fs.mkdirSync(outDir, { recursive: true });

	if (process.argv.includes("--keys-only")) {
		const inMap = JSON.parse(fs.readFileSync(path.resolve(arg("--layer-map-in")), "utf8"));
		const out = {};
		for (const oldId of files) {
			const entry = inMap[oldId];
			if (entry == null) continue;
			const layerId = typeof entry === "object" ? entry.layerId : entry;
			const reply = JSON.parse(fs.readFileSync(path.join(oldDir, oldId + ".json"), "utf8"));
			out[oldId] = { layerId: Number(layerId), keys: keyOrder(reply.data.features) };
		}
		fs.writeFileSync(path.join(outDir, "layer-map.json"), JSON.stringify(out, null, 2));
		console.log("wrote " + path.join(outDir, "layer-map.json"));
		return;
	}

	const dataDir = path.join(outDir, "fake-api-data");
	fs.mkdirSync(dataDir, { recursive: true });
	let nextLayerId = Number(arg("--first-layer-id", "9001"));
	let nextFeatureId = 1000000000001;
	const layerMap = {};
	const idMap = {};

	for (const oldId of files) {
		const reply = JSON.parse(fs.readFileSync(path.join(oldDir, oldId + ".json"), "utf8"));
		const features = reply.data.features.slice().sort((a, b) => a.properties.mamid - b.properties.mamid);
		const numeric = numericKeys(features);
		const newLayerId = nextLayerId++;
		layerMap[oldId] = { layerId: newLayerId, keys: keyOrder(reply.data.features) };
		idMap[oldId] = {};
		const rows = features.map((f) => {
			const featureId = nextFeatureId++;
			idMap[oldId][featureId] = f.properties.mamid;
			const attributes = {};
			for (const [k, v] of Object.entries(f.properties)) {
				if (k === "mamid" || v === null) continue;
				attributes[k] = numeric.has(k) && typeof v === "string" ? toNumber(v) : v;
			}
			Object.assign(attributes, intrinsics(f.geometry));
			return {
				feature_id: featureId,
				etag: '"f' + featureId + '-v1"',
				layer_id: newLayerId,
				name: null,
				description: null,
				geometry: { type: f.geometry.type, coordinates: offsetCoords(f.geometry.coordinates) },
				attributes: attributes,
				valid_from: "2026-12-01T00:00:00Z",
				valid_to: null,
				recorded_at: "2026-12-01T00:00:00Z",
				recorded_to: null,
				data_source: "migration:legacy",
				size_bytes: JSON.stringify(attributes).length,
				created_at: "2026-12-01T00:00:00Z",
				updated_at: "2026-12-01T00:00:00Z",
			};
		});
		fs.writeFileSync(path.join(dataDir, newLayerId + ".json"), JSON.stringify(rows));
		console.log("layer " + oldId + " -> " + newLayerId + ": " + rows.length + " features, " + numeric.size + " keys made numeric");
	}
	fs.writeFileSync(path.join(outDir, "layer-map.json"), JSON.stringify(layerMap, null, 2));
	fs.writeFileSync(path.join(outDir, "feature-id-map.json"), JSON.stringify(idMap));
}

main();
