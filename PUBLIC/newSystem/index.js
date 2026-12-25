"use strict";

// The new-system data source. Same callback interface as tools/tiles.js
// (callback(error: boolean, resultOrMessage)), so index.js can switch
// between the two without changing its routes or its reply envelope.

const { readNewConfig, ConfigError } = require("./config");
const { fetchAllFeatures, fetchFeature, NewApiError } = require("./client");
const { toLegacyFeatureCollection, legacyMamid } = require("./reshape");

let cachedConfig = null;

function getConfig() {
	if (!cachedConfig) cachedConfig = readNewConfig(process.env);
	return cachedConfig;
}

// For tests: forget the cached configuration.
function resetConfig() {
	cachedConfig = null;
}

function toNumber(value) {
	if (typeof value === "number") return value;
	if (typeof value === "string" && /^[0-9]+$/.test(value.trim())) {
		return Number(value.trim());
	}
	return NaN;
}

// Messages sent to the caller never carry configuration values; the log
// line carries the error class and code only.
function fail(callback, error) {
	if (error instanceof ConfigError) {
		console.error("new-system configuration error:", error.message);
		return callback(true, "The layer service is not configured.");
	}
	if (error instanceof NewApiError) {
		console.error("new-system API error:", error.status, error.code);
		return callback(true, "API Error: the layer service did not answer.");
	}
	console.error("new-system error:", error && error.name);
	return callback(true, "API Error: the layer could not be read.");
}

function resolveLayer(config, oldLayerID) {
	const oldId = toNumber(oldLayerID);
	if (!Number.isSafeInteger(oldId)) return null;
	const entry = config.layerMap.get(oldId);
	if (!entry) return null;
	return {
		oldId: oldId,
		layerId: entry.layerId,
		keys: entry.keys,
		idMap: config.featureIdMap ? config.featureIdMap.get(oldId) || null : null,
	};
}

function searchOptions(config, layer) {
	return {
		baseUrl: config.baseUrl,
		orgId: config.orgId,
		layerId: layer.layerId,
		apiKey: config.apiKey,
		vercelBypassSecret: config.vercelBypassSecret,
		pageSize: config.pageSize,
		timeoutMs: config.timeoutMs,
	};
}

function reshape(config, layer, rows) {
	const result = toLegacyFeatureCollection(rows, {
		keys: layer.keys,
		idMap: layer.idMap,
		coordinateDecimals: config.coordinateDecimals,
		stringifyValues: config.stringifyValues,
	});
	console.log(
		"new-system layer " + layer.oldId + " -> " + layer.layerId + ": " +
			result.stats.features + " features, mamid from " +
			JSON.stringify(result.stats.mamidFrom) +
			(result.stats.extraKeys.length
				? ", " + result.stats.extraKeys.length + " keys outside the key list"
				: "")
	);
	return result.collection;
}

// Finds the feature listed under `mamid`, by the rules reshape.js lists it by:
// the id map, then a `mamid` attribute, then the new feature_id. Only the
// first and last can be asked for directly, so a feature known by its
// attribute is found by reading the layer. Returns [] or [row].
async function findByMamid(options, idMap, mamid) {
	if (idMap && idMap.toFeatureId.has(mamid)) {
		return fetchFeature(options, idMap.toFeatureId.get(mamid));
	}
	const isMatch = (row) => legacyMamid(row, idMap) === mamid;
	const direct = (await fetchFeature(options, mamid)).filter(isMatch);
	if (direct.length > 0) return direct;
	return (await fetchAllFeatures(options)).filter(isMatch).slice(0, 1);
}

module.exports = class NewSystemSource {
	static getJSONByLayerID(layerID, callback) {
		let config;
		try {
			config = getConfig();
		} catch (e) {
			return fail(callback, e);
		}
		const layer = resolveLayer(config, layerID);
		if (!layer) return callback(true, "Layer not found.");

		fetchAllFeatures(searchOptions(config, layer))
			.then((rows) => callback(false, reshape(config, layer, rows)))
			.catch((e) => fail(callback, e));
	}

	// featureID is the `mamid` the layer listing returned for the feature.
	static getJSONByFeatureID(layerID, featureID, callback) {
		let config;
		try {
			config = getConfig();
		} catch (e) {
			return fail(callback, e);
		}
		const layer = resolveLayer(config, layerID);
		if (!layer) return callback(true, "Layer not found.");

		const requested = toNumber(featureID);
		if (!Number.isSafeInteger(requested)) {
			return callback(true, "Feature ID (`featureID`) is invalid.");
		}

		findByMamid(searchOptions(config, layer), layer.idMap, requested)
			.then((rows) => callback(false, reshape(config, layer, rows)))
			.catch((e) => fail(callback, e));
	}

	static resetConfig() {
		resetConfig();
	}
};
