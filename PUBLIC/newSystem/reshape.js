"use strict";

// Turns the new API's feature search rows into the legacy GeoJSON layout
// the public API has always returned:
//
//   { "type": "FeatureCollection",
//     "features": [ { "type": "Feature", "geometry": {...},
//                     "properties": { <every layer key>, "mamid": <int> } } ] }
//
// Legacy rules reproduced here:
//   - No feature-level `id` key.
//   - Every feature carries every property key of the layer; a blank is null.
//   - Values are strings (the legacy columns were text); `mamid` is a number
//     and comes last.
//   - Coordinates carry at most 9 decimals (PostGIS ST_AsGeoJSON's default).
//
// New-API details undone here:
//   - The computed `mam_*` intrinsics the search inlines into `attributes`.
//   - Typed values (numbers, booleans) from the migration's number/currency
//     conversion.

// Intrinsics the feature search inlines into each row's attributes.
const INTRINSIC_KEYS = new Set([
	"mam_latitude",
	"mam_longitude",
	"mam_length",
	"mam_area",
	"mam_perimeter",
]);

const MAMID = "mamid";

function legacyValue(value, stringify) {
	if (value === undefined || value === null) return null;
	if (!stringify) return value;
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	return JSON.stringify(value);
}

function roundCoordinates(coords, decimals) {
	if (typeof coords === "number") {
		const factor = Math.pow(10, decimals);
		const rounded = Math.round(coords * factor) / factor;
		// Avoid "-0" in the output.
		return rounded === 0 ? 0 : rounded;
	}
	if (Array.isArray(coords)) {
		return coords.map((c) => roundCoordinates(c, decimals));
	}
	return coords;
}

function legacyGeometry(geometry, decimals) {
	if (geometry == null) return null;
	if (geometry.type === "GeometryCollection") {
		return {
			type: "GeometryCollection",
			geometries: (geometry.geometries || []).map((g) =>
				legacyGeometry(g, decimals)
			),
		};
	}
	return {
		type: geometry.type,
		coordinates:
			decimals == null
				? geometry.coordinates
				: roundCoordinates(geometry.coordinates, decimals),
	};
}

// Which old `mamid` a row answers to:
//   1. the id map from the move, when Lee supplies one;
//   2. a `mamid` attribute, if the migration kept it on the feature;
//   3. otherwise the new feature_id itself (stable int64).
function resolveMamid(row, attributes, idMap) {
	if (idMap && idMap.toMamid.has(row.feature_id)) {
		return { value: idMap.toMamid.get(row.feature_id), source: "idMap" };
	}
	if (attributes[MAMID] != null && attributes[MAMID] !== "") {
		const n = Number(attributes[MAMID]);
		if (Number.isSafeInteger(n)) return { value: n, source: "attribute" };
	}
	return { value: row.feature_id, source: "featureId" };
}

// The mamid a row is listed under, for finding a feature by it.
function legacyMamid(row, idMap) {
	return resolveMamid(row, cleanAttributes(row), idMap).value;
}

// Sets an own property whatever the name is ("__proto__" included).
function setOwn(object, key, value) {
	Object.defineProperty(object, key, {
		value: value,
		enumerable: true,
		configurable: true,
		writable: true,
	});
}

// No prototype, so a key the row lacks (even "constructor") reads undefined.
function cleanAttributes(row) {
	const out = Object.create(null);
	const attributes = row.attributes || {};
	for (const key of Object.keys(attributes)) {
		if (INTRINSIC_KEYS.has(key)) continue;
		out[key] = attributes[key];
	}
	return out;
}

// rows:    the search rows, in any order.
// options: { keys?: string[], idMap?: {toMamid: Map}, coordinateDecimals?: number,
//            stringifyValues?: boolean }
// Returns { collection, stats }.
function toLegacyFeatureCollection(rows, options) {
	options = options || {};
	const stringify = options.stringifyValues !== false;
	const decimals =
		options.coordinateDecimals === undefined ? 9 : options.coordinateDecimals;

	const cleaned = rows.map((row) => {
		if (!Number.isSafeInteger(row.feature_id)) {
			throw new Error(
				"A feature_id is outside JavaScript's safe integer range."
			);
		}
		return { row: row, attributes: cleanAttributes(row) };
	});

	// The key order: the configured legacy key list first, then any other
	// key in first-seen order (kept, never dropped, so no data goes missing).
	const order = [];
	const seen = new Set();
	const addKey = (key) => {
		if (key === MAMID || seen.has(key)) return;
		seen.add(key);
		order.push(key);
	};
	(options.keys || []).forEach(addKey);
	const configured = new Set(order);
	const extraKeys = [];
	for (const item of cleaned) {
		for (const key of Object.keys(item.attributes)) {
			if (!seen.has(key) && key !== MAMID) extraKeys.push(key);
			addKey(key);
		}
	}

	const stats = {
		features: cleaned.length,
		mamidFrom: { idMap: 0, attribute: 0, featureId: 0 },
		nameFromCoreColumn: 0,
		extraKeys: options.keys ? extraKeys : [],
	};

	const features = cleaned.map((item) => {
		const attributes = item.attributes;
		const properties = {};
		for (const key of order) {
			let value = attributes[key];
			if (
				value === undefined &&
				key === "name" &&
				configured.has("name") &&
				item.row.name != null
			) {
				value = item.row.name;
				stats.nameFromCoreColumn += 1;
			}
			setOwn(properties, key, legacyValue(value, stringify));
		}
		const mamid = resolveMamid(item.row, attributes, options.idMap);
		stats.mamidFrom[mamid.source] += 1;
		properties[MAMID] = mamid.value;
		return {
			type: "Feature",
			geometry: legacyGeometry(item.row.geometry, decimals),
			properties: properties,
		};
	});

	return {
		collection: { type: "FeatureCollection", features: features },
		stats: stats,
	};
}

module.exports = {
	INTRINSIC_KEYS,
	toLegacyFeatureCollection,
	legacyMamid,
	legacyValue,
	legacyGeometry,
	roundCoordinates,
};
