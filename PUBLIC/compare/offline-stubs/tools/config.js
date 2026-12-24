"use strict";

// OFFLINE COMPARISON STUB. Never deploy this file.
// Stands in for the real tools/config.js (which holds credentials and is not
// in the repo). It knows one key, read from COMPARE_PUBLIC_KEY, and no
// database, S3 or Cognito settings.

const key = process.env.COMPARE_PUBLIC_KEY;
if (!key) throw new Error("COMPARE_PUBLIC_KEY is not set.");

module.exports = {
	apiKeys: {
		[key]: {
			name: "Offline comparison key",
			map: [],
			scope: ["geojson.read", "mvt.read"],
		},
	},
};
