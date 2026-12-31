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
//   - Values are strings (most legacy columns were text), except the fields the
//     layer map marks "number", whose columns were numeric; `mamid` is a number
//     and comes last.
//   - Coordinates carry at most 9 decimals (PostGIS ST_AsGeoJSON's default).
//
// New-API details undone here:
//   - The computed `mam_*` intrinsics the search inlines into `attributes`.
//   - Typed values (numbers, booleans) from the migration's number/currency
//     conversion; "currency" fields get their "$1,234.00" text back.
//   - Field names the move changed (`foo_` -> `foo`), via the layer map's rename.

// Intrinsics the feature search inlines into each row's attributes.
const INTRINSIC_KEYS = new Set([
	"mam_latitude",
	"mam_longitude",
	"mam_length",
	"mam_area",
	"mam_perimeter",
]);

const MAMID = "mamid";

// The caller may store `mamid` in a 32-bit column, so no reply goes above this.
const MAX_MAMID = 2147483647;
// New features take their `mamid` from here up. Old ones came from a serial
// per layer, far below it, so the two ranges cannot meet.
const NEW_MAMID_START = 1000000000;
// The new API never issues a feature_id below this (ck_feature_identities_id_floor).
const FEATURE_ID_FLOOR = 1000000000000;

// What a layer map may declare for a field.
const FORMAT_CURRENCY = "currency";
const FORMAT_NUMBER = "number";
const FORMATS = [FORMAT_CURRENCY, FORMAT_NUMBER];

const JSON_NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?([eE][+-]?[0-9]+)?$/;

// 1234 -> "$1,234.00", -5 -> "-$5.00". Null when two decimals cannot hold the
// number exactly, so the caller can leave it alone rather than round it.
function formatCurrency(number) {
	const size = Math.abs(number);
	if (!Number.isSafeInteger(Math.trunc(size))) return null;
	const fixed = size.toFixed(2);
	if (Number(fixed) !== size) return null;
	const grouped = fixed.replace(/\B(?=([0-9]{3})+\.)/g, ",");
	return (number < 0 ? "-$" : "$") + grouped;
}

// The value of a field with a declared format, or undefined when the value
// does not fit it ("TBD" in a price) and the usual rules apply.
function formattedValue(value, format) {
	if (format === FORMAT_CURRENCY && typeof value === "number") {
		const text = formatCurrency(value);
		return text === null ? undefined : text;
	}
	if (format === FORMAT_NUMBER) {
		if (typeof value === "number") return value;
		if (typeof value === "string" && JSON_NUMBER.test(value)) {
			const number = Number(value);
			// Numbers JavaScript cannot hold stay text: too many digits, or so
			// small ("1e-400") that they would become zero.
			const vanished = number === 0 && /[1-9]/.test(value.split(/e/i)[0]);
			if (!vanished && Number.isSafeInteger(Math.trunc(number))) return number;
		}
	}
	return undefined;
}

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

function isOldMamid(value) {
	return Number.isSafeInteger(value) && value >= 0 && value < NEW_MAMID_START;
}

// The `mamid` of a feature the old system never had. It depends on the
// feature_id alone, so it is unique and the same on every read. An id with no
// room left is an error: a cut-off number could be another feature's.
function newMamid(featureId) {
	const value = NEW_MAMID_START + (featureId - FEATURE_ID_FLOOR);
	if (value < NEW_MAMID_START || value > MAX_MAMID) {
		throw new Error("A feature_id has no 32-bit mamid.");
	}
	return value;
}

// The `mamid` of each row, in row order:
//   1. the id map from the move, when Lee supplies one;
//   2. a `mamid` attribute, if the migration kept it on the feature, unless
//      the id map or an older feature already has that number;
//   3. otherwise a number made from the feature_id (newMamid).
function resolveMamids(items, idMap) {
	const taken = new Set(idMap ? idMap.toMamid.values() : []);
	const resolved = new Map();
	const byAge = items.slice().sort((a, b) => a.row.feature_id - b.row.feature_id);
	for (const item of byAge) {
		const featureId = item.row.feature_id;
		if (idMap && idMap.toMamid.has(featureId)) {
			resolved.set(item, { value: idMap.toMamid.get(featureId), source: "idMap" });
			continue;
		}
		const raw = item.attributes[MAMID];
		const kept = raw == null || String(raw).trim() === "" ? NaN : Number(raw);
		if (isOldMamid(kept) && !taken.has(kept)) {
			taken.add(kept);
			resolved.set(item, { value: kept, source: "attribute" });
			continue;
		}
		resolved.set(item, { value: newMamid(featureId), source: "featureId" });
	}
	return items.map((item) => resolved.get(item));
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

// The renames (old name -> new name) that hold for these rows. When the layer
// also has values under the OLD name, the two are separate fields, so that
// rename is dropped and each is output under its own name: nothing is lost.
// An old name that is another rename's new name is expected to have values.
function activeRenames(rows, rename) {
	const active = new Map(rename || []);
	const dropped = [];
	if (active.size === 0) return { active, dropped };
	const withValues = new Set();
	for (const row of rows) {
		const attributes = row.attributes || {};
		for (const key of Object.keys(attributes)) {
			if (attributes[key] != null) withValues.add(key);
		}
	}
	// Dropping one rename can expose another, so repeat until none is left.
	for (;;) {
		const targets = new Set(active.values());
		const clash = [...active.keys()].find((old) => withValues.has(old) && !targets.has(old));
		if (clash === undefined) return { active, dropped };
		active.delete(clash);
		dropped.push(clash);
	}
}

// The row's attributes under their old names, without the intrinsics.
// No prototype, so a key the row lacks (even "constructor") reads undefined.
function cleanAttributes(row, renames, oldNames) {
	const out = Object.create(null);
	const attributes = row.attributes || {};
	for (const key of Object.keys(attributes)) {
		if (INTRINSIC_KEYS.has(key)) continue;
		const oldName = oldNames.get(key);
		// A renamed field's old name, blank on every row (see activeRenames).
		if (oldName === undefined && renames.has(key)) continue;
		out[oldName === undefined ? key : oldName] = attributes[key];
	}
	return out;
}

// rows:    the search rows, in any order.
// options: { keys?: string[], formats?: Map<old name, "currency"|"number">,
//            rename?: Map<old name, new name>, idMap?: {toMamid: Map}, coordinateDecimals?: number,
//            stringifyValues?: boolean }
// Returns { collection, stats }.
function toLegacyFeatureCollection(rows, options) {
	options = options || {};
	const stringify = options.stringifyValues !== false;
	const decimals =
		options.coordinateDecimals === undefined ? 9 : options.coordinateDecimals;

	const formats = options.formats || new Map();
	const { active: renames, dropped: renamesDropped } = activeRenames(rows, options.rename);
	const oldNames = new Map([...renames].map(([oldName, newName]) => [newName, oldName]));

	const cleaned = rows.map((row) => {
		if (!Number.isSafeInteger(row.feature_id)) {
			throw new Error(
				"A feature_id is outside JavaScript's safe integer range."
			);
		}
		return { row: row, attributes: cleanAttributes(row, renames, oldNames) };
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
		renamesDropped: renamesDropped,
	};

	const mamids = resolveMamids(cleaned, options.idMap);
	const features = cleaned.map((item, index) => {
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
			const formatted = formattedValue(value, formats.get(key));
			setOwn(properties, key, formatted === undefined ? legacyValue(value, stringify) : formatted);
		}
		const mamid = mamids[index];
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
	FORMATS,
	FORMAT_CURRENCY,
	FORMAT_NUMBER,
	INTRINSIC_KEYS,
	MAMID,
	MAX_MAMID,
	NEW_MAMID_START,
	FEATURE_ID_FLOOR,
	isOldMamid,
	formatCurrency,
	toLegacyFeatureCollection,
	legacyValue,
	legacyGeometry,
	roundCoordinates,
};
