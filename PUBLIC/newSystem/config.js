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

// Layer map: old layer id -> new layer id, optionally with the old reply's
// property keys in order.
//   { "101": 9001 }
//   { "101": { "layerId": 9001, "keys": ["id", "lot", ...] } }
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
		if (typeof entry === "number" || typeof entry === "string") {
			layerId = positiveInt(entry, "Layer map value for " + oldLayerId);
		} else if (entry && typeof entry === "object") {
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
		} else {
			throw new ConfigError("Layer map entry for " + oldLayerId + " is invalid.");
		}
		map.set(oldLayerId, { layerId: layerId, keys: keys });
	}
	if (map.size === 0) {
		throw new ConfigError("The layer map is empty.");
	}
	return map;
}

// Optional feature id map, the hook for Lee's old-to-new list from the move.
// Keyed by OLD layer id: { "101": { "<new feature_id>": <old mamid> } }.
// Without it, the new feature_id is passed through as `mamid`.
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
			const mamid = Number(pairs[newId]);
			if (!Number.isSafeInteger(mamid)) {
				throw new ConfigError(
					"Feature id map for layer " + oldLayerId + " has a non-integer mamid."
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
