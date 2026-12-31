"use strict";

// The new-system data source. Same callback interface as tools/tiles.js
// (callback(error: boolean, resultOrMessage)), so index.js can switch
// between the two without changing its routes or its reply envelope.

const { readNewConfig, ConfigError } = require("./config");
const { fetchAllFeatures, NewApiError } = require("./client");
const { toLegacyFeatureCollection } = require("./reshape");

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
	if (entry.retired) return { oldId: oldId, retired: true };
	return {
		oldId: oldId,
		layerId: entry.layerId,
		keys: entry.keys,
		formats: entry.formats,
		rename: entry.rename,
		idMap: config.featureIdMap ? config.featureIdMap.get(oldId) || null : null,
	};
}

// Only a layer the map marks retired gets this. A mapped layer that cannot be
// read is always an error, so the caller never takes a failure for "no lots".
function retiredReply(layer) {
	console.log("new-system layer " + layer.oldId + ": retired, empty reply");
	return { type: "FeatureCollection", features: [] };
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
		formats: layer.formats,
		rename: layer.rename,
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
				: "") +
			(result.stats.renamesDropped.length
				? ", " + result.stats.renamesDropped.length + " renames not applied (old name still in use)"
				: "")
	);
	return result.collection;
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

		if (layer.retired) return callback(false, retiredReply(layer));

		fetchAllFeatures(searchOptions(config, layer))
			.then((rows) => callback(false, reshape(config, layer, rows)))
			.catch((e) => fail(callback, e));
	}

	// featureID is the `mamid` the layer listing returned for the feature. The
	// reply is picked out of that listing, so it is the same feature with the
	// same keys: a key may exist only on other rows, and a `mamid` may come
	// from an attribute, so neither can be known from one row.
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

		if (layer.retired) return callback(false, retiredReply(layer));

		fetchAllFeatures(searchOptions(config, layer))
			.then((rows) => {
				const collection = reshape(config, layer, rows);
				const listed = collection.features.find((f) => f.properties.mamid === requested);
				callback(false, { type: collection.type, features: listed ? [listed] : [] });
			})
			.catch((e) => fail(callback, e));
	}

	static resetConfig() {
		resetConfig();
	}
};
