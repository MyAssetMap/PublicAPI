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
//     "infer number where safe" for text columns), and price text
//     ("$1,234.00") becomes one wherever it parses;
//   - field names are normalized (`foo_` -> `foo`, `foo__2` -> `foo_2`), with a
//     numeric suffix when two fields land on one name;
//   - geometry is 2D GeoJSON at full precision (a tiny offset is added below
//     the legacy 9-decimal precision, so rounding is exercised);
//   - the search inlines `mam_*` intrinsics into attributes.
//
// It also writes the layer map (new id, key order, formats and renames) and the
// old-to-new feature id map, in the formats the Lambda reads. For a layer map
// to use against a real API, see make-layer-map.js.
//
//   node compare/make-fake-data.js --old <dir of old replies> --out <dir>
//        [--first-layer-id 9001] [--layers 101,102]

const fs = require("fs");
const path = require("path");

const { CORE_COLUMNS, currencyNumber, describeFields, keyOrder, sanitizeKey } = require("./make-layer-map");

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i === -1 ? fallback : process.argv[i + 1];
}

const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

function numericKeys(features) {
	const candidates = new Map();
	for (const f of features) {
		for (const [k, v] of Object.entries(f.properties || {})) {
			if (k === "mamid") continue;
			if (!candidates.has(k)) candidates.set(k, true);
			if (v === null) continue;
			if (typeof v === "number") continue;
			if (typeof v !== "string" || !NUMBER.test(v)) {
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

// The attribute name the migration gives each field, in key order: its
// normalized name, with a suffix while an earlier field holds that one.
function newNames(keys) {
	const names = new Map();
	const used = new Set();
	for (const key of keys) {
		let name = CORE_COLUMNS.includes(key) ? key : sanitizeKey(key);
		if (name === null) continue; // no usable character: the migration drops it
		for (let n = 2; used.has(name); n += 1) name += "_" + n;
		used.add(name);
		names.set(key, name);
	}
	return names;
}

function main() {
	if (process.argv.includes("--keys-only")) {
		throw new Error("--keys-only is now compare/make-layer-map.js");
	}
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
		const keys = keyOrder(reply.data.features);
		const formats = describeFields(features).formats;
		const names = newNames(keys);
		const renamed = [...names].filter(([oldName, newName]) => oldName !== newName);
		layerMap[oldId] = {
			layerId: newLayerId,
			keys: keys,
			formats: Object.fromEntries(formats),
			rename: Object.fromEntries(renamed),
		};
		idMap[oldId] = {};
		const rows = features.map((f) => {
			const featureId = nextFeatureId++;
			idMap[oldId][featureId] = f.properties.mamid;
			const attributes = {};
			for (const [k, v] of Object.entries(f.properties)) {
				if (v === null || !names.has(k)) continue;
				let value = v;
				if (typeof v === "string") {
					if (numeric.has(k)) value = Number(v);
					else if (formats.get(k) === "currency" && currencyNumber(v) !== null) value = currencyNumber(v);
				}
				attributes[names.get(k)] = value;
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
		console.log("layer " + oldId + " -> " + newLayerId + ": " + rows.length + " features, " + numeric.size + " keys made numeric, " + formats.size + " with a format, " + renamed.length + " renamed");
	}
	fs.writeFileSync(path.join(outDir, "layer-map.json"), JSON.stringify(layerMap, null, 2));
	fs.writeFileSync(path.join(outDir, "feature-id-map.json"), JSON.stringify(idMap));
}

main();
