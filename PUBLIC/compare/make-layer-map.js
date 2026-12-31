"use strict";

// Generates the Lambda's layer map from saved OLD replies and a plain
// old -> new layer id map: key order, formats and renamed fields.
//
//   node compare/make-layer-map.js --old <dir> --layer-map-in <file>
//        [--new <dir>] [--out <dir>]
//
//   --old           Saved old replies, <old layer id>.json.
//   --layer-map-in  { "<old id>": <new id> }, or an earlier generated map.
//                   { "<old id>": { "retired": true } } is kept as it is.
//   --new           Replies of the new path for the same layers (also
//                   <old layer id>.json, as run.js saves them), to find the
//                   fields the move renamed. Without it, renames are not found.
//   --out           Writes <out>/layer-map.json (default compare/out, untracked).
//
// The output names a customer's fields: never commit it. The console shows
// field names and counts, never a value.

const fs = require("fs");
const path = require("path");

const readJSON = require("./read-json");
const { parseLayerMap } = require("../newSystem/config");
const { FORMAT_CURRENCY, FORMAT_NUMBER, MAMID, formatCurrency } = require("../newSystem/reshape");

const DOLLARS = /^\s*(-?)\s*\$\s*(-?)\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*$/;
const PLAIN = /^\s*-?[0-9][0-9,]*(\.[0-9]+)?\s*$/;
const NUMBER = /^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/;

// Columns the move puts in the feature's own name/description, not in attributes.
const CORE_COLUMNS = ["name", "description"];
const RESERVED = new Set(CORE_COLUMNS.concat(["feature_id", "geometry", "layer_id", "created_at"]));

// Digits as a number; null when JavaScript would make them zero or Infinity.
function representable(digits) {
	const number = Number(digits.replace(/,/g, ""));
	return Number.isFinite(number) && (number !== 0 || !/[1-9]/.test(digits)) ? number : null;
}

// "1,234.50" -> 1234.5; null when the text is not a plain amount.
function plainNumber(text) {
	return PLAIN.test(text) ? representable(text) : null;
}

// "$1,234.00" -> 1234; null when the text is not a "$" amount.
function currencyNumber(text) {
	const m = DOLLARS.exec(text);
	if (!m || (m[1] && m[2])) return null;
	const size = representable(m[3]);
	return size !== null && (m[1] || m[2]) ? -size : size;
}

// The attribute key the move gives a column (SanitizeKey in myassetmap-api's
// internal/attrschema/keys.go); null when it has no usable character.
function sanitizeKey(name) {
	let key = name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
	if (key === "") return null;
	if (/^[0-9]/.test(key)) key = "f_" + key;
	if (RESERVED.has(key) || key.startsWith("mam_")) key = "f_" + key;
	return key.slice(0, 63).replace(/_+$/, "");
}

function keyOrder(features) {
	const order = new Set();
	for (const f of features) {
		for (const k of Object.keys(f.properties || {})) if (k !== MAMID) order.add(k);
	}
	return [...order];
}

// Fields whose every value is a plain number, which the move turns into numbers.
function numericKeys(features) {
	const candidates = new Map();
	for (const f of features) {
		for (const [k, v] of Object.entries(f.properties || {})) {
			if (k === MAMID) continue;
			if (!candidates.has(k)) candidates.set(k, true);
			if (v === null) continue;
			if (typeof v === "number") continue;
			if (typeof v !== "string" || !NUMBER.test(v) || plainNumber(v) === null) {
				candidates.set(k, false);
			}
		}
	}
	return new Set([...candidates].filter(([, ok]) => ok).map(([k]) => k));
}

// Returns { formats: Map<field, format>, inexact: Map<field, count> }.
//   number:   every value is a JSON number (the old column was numeric).
//   currency: at least as many values are "$" text as plain numbers. The new API
//             has the bare number for both, so one of the two forms must win.
// `inexact` counts the number-like text that will come back written differently.
function describeFields(features) {
	const formats = new Map();
	const inexact = new Map();
	const numeric = numericKeys(features);
	for (const key of keyOrder(features)) {
		let numbers = 0;
		let others = 0;
		let plain = 0;
		let rewritten = 0; // plain text: "1.50" -> "1.5", "2,000" -> "2000"
		const dollars = [];
		for (const f of features) {
			const v = (f.properties || {})[key];
			if (v === null || v === undefined) continue;
			if (typeof v === "number") numbers += 1;
			else others += 1;
			if (typeof v !== "string") continue;
			if (currencyNumber(v) !== null) dollars.push(v);
			else if (plainNumber(v) !== null) {
				plain += 1;
				if (String(plainNumber(v)) !== v) rewritten += 1;
			}
		}
		if (numbers > 0 && others === 0) formats.set(key, FORMAT_NUMBER);
		if (numeric.has(key) && rewritten > 0) inexact.set(key, rewritten);
		if (dollars.length === 0) continue;
		if (dollars.length >= plain) {
			formats.set(key, FORMAT_CURRENCY);
			const changed = dollars.filter((v) => formatCurrency(currencyNumber(v)) !== v).length;
			if (changed + plain > 0) inexact.set(key, changed + plain);
		} else {
			inexact.set(key, dollars.length + rewritten);
		}
	}
	return { formats, inexact };
}

// Blank text counts as no value: the move stores it as null.
function fieldsWithValues(features) {
	const fields = new Set();
	for (const f of features) {
		for (const [k, v] of Object.entries(f.properties || {})) if (v !== null && v !== "") fields.add(k);
	}
	return fields;
}

// True for the names the move tries when `base` is taken: base_2, base_2_3, ...
function isSuffixed(name, base) {
	return name.startsWith(base + "_") && /^[0-9]+(_[0-9]+)*$/.test(name.slice(base.length + 1));
}

// Old name -> new name, for old fields that have no value in the new reply
// while their normalized name is there as an extra key. When several old
// fields normalize to one name, which got the suffix cannot be told from the
// names, so those are left out and returned in `unclear`.
function findRenames(oldKeys, newFeatures) {
	const oldNames = new Set(oldKeys);
	const extra = new Set(keyOrder(newFeatures).filter((k) => !oldNames.has(k)));
	const answered = fieldsWithValues(newFeatures);
	const byBase = new Map();
	for (const key of oldKeys) {
		const base = CORE_COLUMNS.includes(key) ? null : sanitizeKey(key);
		if (base !== null) byBase.set(base, (byBase.get(base) || []).concat(key));
	}
	const shared = [...byBase].filter(([, fields]) => fields.length > 1).map(([base]) => base);

	const rename = new Map();
	const unclear = [];
	for (const [base, fields] of byBase) {
		if (shared.some((s) => s === base || isSuffixed(base, s))) {
			unclear.push(...fields);
			continue;
		}
		const field = fields[0];
		if (field !== base && extra.has(base) && !answered.has(field)) {
			rename.set(field, base);
		}
	}
	return { rename, unclear };
}

function readFeatures(dir, oldId) {
	const file = path.join(dir, oldId + ".json");
	if (!fs.existsSync(file)) return null;
	const reply = readJSON(file);
	if (!reply || !reply.data || !Array.isArray(reply.data.features)) {
		throw new Error("layer " + oldId + ": the saved reply has no features list");
	}
	return reply.data.features;
}

function layerEntry(layerId, keys, formats, rename) {
	const entry = { layerId: layerId };
	if (keys) entry.keys = keys;
	if (formats && formats.size) entry.formats = Object.fromEntries(formats);
	if (rename && rename.size) entry.rename = Object.fromEntries(rename);
	return entry;
}

// Returns { map, notes }. inMap is the parsed JSON of --layer-map-in.
function makeLayerMap(inMap, oldDir, newDir) {
	const map = {};
	const notes = [];
	for (const [oldId, given] of parseLayerMap(inMap)) {
		const note = (text) => notes.push("layer " + oldId + ": " + text);
		const list = (fields) => fields.map((f) => JSON.stringify(f)).join(", ");
		const features = readFeatures(oldDir, oldId);
		if (given.retired) {
			if (features && features.length) {
				note("marked retired, but its saved old reply has " + features.length + " features");
			}
			map[oldId] = { retired: true };
			continue;
		}
		if (!features) {
			note("no saved old reply; its entry is kept as given");
			map[oldId] = layerEntry(given.layerId, given.keys, given.formats, given.rename);
			continue;
		}
		const keys = keyOrder(features);
		const { formats, inexact } = describeFields(features);
		for (const [field, count] of inexact) {
			note("field " + JSON.stringify(field) + ": " + count + " amounts will be written differently");
		}

		// Renames of an earlier map stay: replies made with it no longer show them.
		const rename = new Map([...(given.rename || [])].filter(([field]) => keys.includes(field)));
		const newFeatures = newDir ? readFeatures(newDir, oldId) : null;
		if (newFeatures) {
			const found = findRenames(keys, newFeatures);
			for (const [field, name] of found.rename) rename.set(field, name);
			const unclear = found.unclear.filter((f) => !rename.has(f));
			if (unclear.length) note("check by hand, these fields share a new name: " + list(unclear));
			const answered = fieldsWithValues(newFeatures);
			const lost = [...fieldsWithValues(features)].filter(
				(f) => keys.includes(f) && !answered.has(f) && !rename.has(f) && !unclear.includes(f)
			);
			if (lost.length) note("these fields have values in the old reply only: " + list(lost));
		} else {
			const likely = keys.filter(
				(k) => !rename.has(k) && !CORE_COLUMNS.includes(k) && sanitizeKey(k) !== k
			);
			if (likely.length) note("no new reply, so these likely renames are not mapped: " + list(likely));
		}
		map[oldId] = layerEntry(given.layerId, keys, formats, rename);
	}
	// The Lambda must accept what is written.
	parseLayerMap(map);
	return { map, notes };
}

function main(args) {
	const arg = (name, fallback) => {
		const i = args.indexOf(name);
		if (i !== -1 && args[i + 1]) return args[i + 1];
		if (fallback === undefined) throw new Error(name + " is required");
		return fallback;
	};
	const oldDir = path.resolve(arg("--old"));
	const newDir = arg("--new", null);
	const outDir = path.resolve(arg("--out", path.join(__dirname, "out")));
	const inMap = readJSON(path.resolve(arg("--layer-map-in")));

	const { map, notes } = makeLayerMap(inMap, oldDir, newDir && path.resolve(newDir));
	fs.mkdirSync(outDir, { recursive: true });
	const file = path.join(outDir, "layer-map.json");
	fs.writeFileSync(file, JSON.stringify(map, null, 2) + "\n");
	notes.forEach((n) => console.log(n));
	console.log("wrote " + file);
}

module.exports = {
	CORE_COLUMNS,
	currencyNumber,
	describeFields,
	findRenames,
	keyOrder,
	makeLayerMap,
	numericKeys,
	plainNumber,
	sanitizeKey,
};

if (require.main === module) {
	try {
		main(process.argv.slice(2));
	} catch (e) {
		console.error("make-layer-map failed:", e.message);
		process.exit(1);
	}
}
