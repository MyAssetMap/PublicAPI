"use strict";

// OFFLINE COMPARISON STUB. Never deploy this file.
// Stands in for the old data path (legacy database + tile server): answers
// with the `data` of a saved old reply, <OLD_SNAPSHOT_DIR>/<layer id>.json,
// through the same callback interface as the real tools/tiles.js.

const fs = require("fs");
const path = require("path");

function snapshot(layerID) {
	const dir = process.env.OLD_SNAPSHOT_DIR;
	if (!dir) return null;
	const file = path.join(dir, String(layerID) + ".json");
	if (!fs.existsSync(file)) return null;
	const text = fs.readFileSync(file, "utf8");
	try {
		return JSON.parse(text).data;
	} catch (e) {
		// The parser's error quotes the reply (as in compare/read-json.js, not in the bundle).
		throw new Error(file + " is not valid JSON");
	}
}

module.exports = class OfflineTiles {
	static getJSONByLayerID(layerID, callback) {
		const data = snapshot(layerID);
		if (!data) return callback(true, "Layer not found.");
		return callback(false, data);
	}

	static getJSONByFeatureID(layerID, featureID, callback) {
		const data = snapshot(layerID);
		if (!data) return callback(true, "Layer not found.");
		return callback(false, {
			type: "FeatureCollection",
			features: data.features.filter((f) => String(f.properties.mamid) === String(featureID)),
		});
	}

	static getMVTByLayerID(layerID, box, callback) {
		return callback(true, "Not available offline.");
	}
};
