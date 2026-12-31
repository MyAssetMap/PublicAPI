"use strict";

// Configuration for the new-system data path.
//
// The Lambda serves `POST /layer/geojson/get` from one of two backends:
//   - "old" (the default): the legacy database and tile server, unchanged.
//   - "new": the new MyAssetMap API's feature search, reshaped into the
//     legacy GeoJSON reply.
//
// Every value comes from the environment (or from a JSON file the bundle
// carries), never from the repository. Nothing here is ever logged: error
// messages name the variable, never its value.

const fs = require("fs");
const path = require("path");

const { FORMATS, INTRINSIC_KEYS, MAMID, NEW_MAMID_START, isOldMamid } = require("./reshape");

const BACKEND_OLD = "old";
const BACKEND_NEW = "new";

// The search route's page cap (MaxSearchLimit on the API side).
const MAX_PAGE_SIZE = 1000;

class ConfigError extends Error {}

function readBackend(env) {
	const raw = (env.PUBLIC_API_BACKEND || BACKEND_OLD).trim().toLowerCase();
	if (raw !== BACKEND_OLD && raw !== BACKEND_NEW) {
		throw new ConfigError(
			'PUBLIC_API_BACKEND must be "old" or "new" (got an unknown value).'
		);
	}
	return raw;
}

function isNewBackend(env) {
	return readBackend(env || process.env) === BACKEND_NEW;
}

function required(env, name) {
	const value = env[name];
	if (value == null || String(value).trim() === "") {
		throw new ConfigError(name + " is required when PUBLIC_API_BACKEND=new.");
	}
	return String(value).trim();
}

function positiveInt(value, name) {
	const text = String(value).trim();
	if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(Number(text))) {
		throw new ConfigError(name + " must be a positive whole number.");
	}
	return Number(text);
}

function intInRange(env, name, fallback, min, max) {
	if (env[name] == null || String(env[name]).trim() === "") return fallback;
	const text = String(env[name]).trim();
	const n = Number(text);
	if (!/^[0-9]+$/.test(text) || n < min || n > max) {
		throw new ConfigError(
			name + " must be a whole number from " + min + " to " + max + "."
		);
	}
	return n;
}

function flag(env, name, fallback) {
	if (env[name] == null || String(env[name]).trim() === "") return fallback;
	const v = String(env[name]).trim().toLowerCase();
	if (["1", "true", "yes", "on"].includes(v)) return true;
	if (["0", "false", "no", "off"].includes(v)) return false;
	throw new ConfigError(name + " must be true or false.");
}

function readJSON(env, inlineName, fileName, baseDir) {
	const inline = env[inlineName];
	const file = env[fileName];
	if (inline != null && String(inline).trim() !== "") {
		try {
			return JSON.parse(inline);
		} catch (e) {
			throw new ConfigError(inlineName + " is not valid JSON.");
		}
	}
	if (file != null && String(file).trim() !== "") {
		const resolved = path.isAbsolute(file) ? file : path.join(baseDir, file);
		let text;
		try {
			text = fs.readFileSync(resolved, "utf8");
		} catch (e) {
			throw new ConfigError(fileName + " could not be read.");
		}
		try {
			return JSON.parse(text);
		} catch (e) {
			throw new ConfigError(fileName + " is not valid JSON.");
		}
	}
	return null;
}

// An optional secret, given inline or as a file. Unset (or blank) in both is
// null; a named file that is missing or empty is an error, not "unset".
function optionalSecret(env, inlineName, fileName, baseDir) {
	let name = inlineName;
	let value = env[inlineName] == null ? "" : String(env[inlineName]).trim();
	const file = env[fileName] == null ? "" : String(env[fileName]).trim();
	if (value === "") {
		if (file === "") return null;
		name = fileName;
		try {
			value = fs.readFileSync(path.resolve(baseDir, file), "utf8").trim();
		} catch (e) {
			throw new ConfigError(fileName + " could not be read.");
		}
		if (value === "") throw new ConfigError(fileName + " is empty.");
	}
	// It is sent as a header, so refuse what a header cannot carry.
	if (!/^[\x21-\x7e]+$/.test(value)) {
		throw new ConfigError(name + " must be one line of printable characters without spaces.");
	}
	return value;
}

const LAYER_ENTRY_KEYS = ["layerId", "keys", "formats", "rename"];

// An optional { <field name>: <string> } object of a layer map entry, as a Map
// (so "__proto__" is an ordinary name). Every field is an old reply name, so
// it must be in the layer's key list when there is one.
function parseFieldMap(raw, what, keys) {
	if (raw == null) return null;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new ConfigError(what + " must be an object keyed by field name.");
	}
	const map = new Map();
	for (const field of Object.keys(raw)) {
		const label = what + ", field " + JSON.stringify(field);
		if (field === "" || field === MAMID) {
			throw new ConfigError(label + ": this name cannot be configured.");
		}
		if (keys && !keys.includes(field)) {
			throw new ConfigError(label + ": not in the layer's keys (use the old reply's name).");
		}
		map.set(field, raw[field]);
	}
	return map.size === 0 ? null : map;
}

function parseFormats(raw, oldLayerId, keys) {
	const what = "formats for layer " + oldLayerId;
	const formats = parseFieldMap(raw, what, keys);
	for (const [field, format] of formats || []) {
		if (!FORMATS.includes(format)) {
			throw new ConfigError(
				what + ", field " + JSON.stringify(field) + ": must be one of " + FORMATS.join(", ") + "."
			);
		}
	}
	return formats;
}

// Old name -> new attribute name. Each attribute may fill one old field only,
// so a target that is also an old field must itself be renamed elsewhere.
function parseRename(raw, oldLayerId, keys) {
	const what = "rename for layer " + oldLayerId;
	const rename = parseFieldMap(raw, what, keys);
	const targets = new Set();
	for (const [field, target] of rename || []) {
		const label = what + ", field " + JSON.stringify(field);
		if (typeof target !== "string" || target === "") {
			throw new ConfigError(label + ": the new name must be text.");
		}
		if (target === field) {
			throw new ConfigError(label + ": the new name is the same as the old one.");
		}
		if (target === MAMID || INTRINSIC_KEYS.has(target)) {
			throw new ConfigError(label + ": the new name is reserved.");
		}
		if (targets.has(target)) {
			throw new ConfigError(label + ": another field already takes the same new name.");
		}
		if (keys && keys.includes(target) && !rename.has(target)) {
			throw new ConfigError(label + ": the new name is also an old field, which would lose its value.");
		}
		targets.add(target);
	}
	return rename;
}

// Layer map: old layer id -> new layer id, optionally with the old reply's
// property keys in order, the fields that were not plain text, and the fields
// the move renamed. `formats` and `rename` are keyed by the OLD name.
//   { "101": 9001 }
//   { "101": { "layerId": 9001, "keys": ["id", "lot", "price", "foo_"],
//              "formats": { "id": "number", "price": "currency" },
//              "rename": { "foo_": "foo" } } }
// A layer the caller still asks for but that has no new layer is marked
// retired, and answers with an empty list:
//   { "103": { "retired": true } }
function parseLayerMap(raw) {
	if (raw == null || typeof raw !== "object" || Array.isArray(raw)) {
		throw new ConfigError(
			"NEW_API_LAYER_MAP (or NEW_API_LAYER_MAP_FILE) is required and must be a JSON object."
		);
	}
	const map = new Map();
	for (const oldId of Object.keys(raw)) {
		const entry = raw[oldId];
		const oldLayerId = positiveInt(oldId, "Layer map key");
		if (map.has(oldLayerId)) {
			throw new ConfigError("The layer map repeats layer " + oldLayerId + ".");
		}
		let layerId;
		let keys = null;
		let formats = null;
		let rename = null;
		if (typeof entry === "number" || typeof entry === "string") {
			layerId = positiveInt(entry, "Layer map value for " + oldLayerId);
		} else if (entry && typeof entry === "object" && "retired" in entry) {
			if (entry.retired !== true || Object.keys(entry).length !== 1) {
				throw new ConfigError(
					"Layer map entry for " + oldLayerId + ': "retired" must be true and the only setting.'
				);
			}
			map.set(oldLayerId, { retired: true });
			continue;
		} else if (entry && typeof entry === "object") {
			const unknown = Object.keys(entry).find((k) => !LAYER_ENTRY_KEYS.includes(k));
			if (unknown !== undefined) {
				throw new ConfigError(
					"Layer map entry for " + oldLayerId + " has an unknown setting " + JSON.stringify(unknown) + "."
				);
			}
			layerId = positiveInt(entry.layerId, "layerId for " + oldLayerId);
			if (entry.keys != null) {
				if (
					!Array.isArray(entry.keys) ||
					entry.keys.some((k) => typeof k !== "string" || k === "")
				) {
					throw new ConfigError(
						"keys for layer " + oldLayerId + " must be a list of names."
					);
				}
				keys = entry.keys.slice();
			}
			formats = parseFormats(entry.formats, oldLayerId, keys);
			rename = parseRename(entry.rename, oldLayerId, keys);
		} else {
			throw new ConfigError("Layer map entry for " + oldLayerId + " is invalid.");
		}
		map.set(oldLayerId, { layerId: layerId, keys: keys, formats: formats, rename: rename });
	}
	if (map.size === 0) {
		throw new ConfigError("The layer map is empty.");
	}
	return map;
}

// Optional feature id map, the hook for Lee's old-to-new list from the move.
// Keyed by OLD layer id: { "101": { "<new feature_id>": <old mamid> } }.
// A feature that is not in it gets a new `mamid` (see reshape.js).
function parseFeatureIdMap(raw) {
	if (raw == null) return null;
	if (typeof raw !== "object" || Array.isArray(raw)) {
		throw new ConfigError("The feature id map must be a JSON object.");
	}
	const byLayer = new Map();
	for (const oldId of Object.keys(raw)) {
		const oldLayerId = positiveInt(oldId, "Feature id map key");
		if (byLayer.has(oldLayerId)) {
			throw new ConfigError("The feature id map repeats layer " + oldLayerId + ".");
		}
		const pairs = raw[oldId];
		if (pairs == null || typeof pairs !== "object" || Array.isArray(pairs)) {
			throw new ConfigError(
				"Feature id map for layer " + oldLayerId + " must be an object."
			);
		}
		const toMamid = new Map();
		const toFeatureId = new Map();
		for (const newId of Object.keys(pairs)) {
			const featureId = positiveInt(newId, "Feature id in the id map");
			const given = pairs[newId];
			const mamid = typeof given === "string" && given.trim() !== "" ? Number(given) : given;
			if (!isOldMamid(mamid)) {
				throw new ConfigError(
					"Feature id map for layer " + oldLayerId +
						" has a mamid that is not a whole number below " + NEW_MAMID_START + "."
				);
			}
			if (toMamid.has(featureId)) {
				throw new ConfigError(
					"Feature id map for layer " + oldLayerId + " repeats a feature id."
				);
			}
			if (toFeatureId.has(mamid)) {
				throw new ConfigError(
					"Feature id map for layer " + oldLayerId + " repeats a mamid."
				);
			}
			toMamid.set(featureId, mamid);
			toFeatureId.set(mamid, featureId);
		}
		byLayer.set(oldLayerId, { toMamid: toMamid, toFeatureId: toFeatureId });
	}
	return byLayer;
}

function readNewConfig(env, baseDir) {
	env = env || process.env;
	baseDir = baseDir || path.join(__dirname, "..");

	const baseUrlText = required(env, "NEW_API_BASE_URL").replace(/\/+$/, "");
	let baseUrl;
	try {
		baseUrl = new URL(baseUrlText);
	} catch (e) {
		throw new ConfigError("NEW_API_BASE_URL is not a valid URL.");
	}
	const allowHttp = flag(env, "NEW_API_ALLOW_HTTP", false);
	if (baseUrl.protocol !== "https:" && !(allowHttp && baseUrl.protocol === "http:")) {
		throw new ConfigError(
			"NEW_API_BASE_URL must use https (NEW_API_ALLOW_HTTP=true allows http for a local fake)."
		);
	}

	return {
		baseUrl: baseUrlText,
		orgId: positiveInt(required(env, "NEW_API_ORG_ID"), "NEW_API_ORG_ID"),
		apiKey: required(env, "NEW_API_KEY"),
		// UAT testing only; must stay unset in production.
		vercelBypassSecret: optionalSecret(
			env,
			"NEW_API_VERCEL_BYPASS_SECRET",
			"NEW_API_VERCEL_BYPASS_SECRET_FILE",
			baseDir
		),
		layerMap: parseLayerMap(
			readJSON(env, "NEW_API_LAYER_MAP", "NEW_API_LAYER_MAP_FILE", baseDir)
		),
		featureIdMap: parseFeatureIdMap(
			readJSON(
				env,
				"NEW_API_FEATURE_ID_MAP",
				"NEW_API_FEATURE_ID_MAP_FILE",
				baseDir
			)
		),
		pageSize: intInRange(env, "NEW_API_PAGE_SIZE", MAX_PAGE_SIZE, 1, MAX_PAGE_SIZE),
		timeoutMs: intInRange(env, "NEW_API_TIMEOUT_MS", 20000, 100, 120000),
		coordinateDecimals: intInRange(env, "NEW_API_COORD_DECIMALS", 9, 0, 15),
		stringifyValues: flag(env, "NEW_API_STRINGIFY_VALUES", true),
	};
}

module.exports = {
	BACKEND_OLD,
	BACKEND_NEW,
	MAX_PAGE_SIZE,
	ConfigError,
	readBackend,
	isNewBackend,
	readNewConfig,
	parseLayerMap,
	parseFeatureIdMap,
};
