"use strict";

// Invokes the Lambda handler in-process with an API Gateway (REST, v1)
// event for `POST /layer/geojson/get`, and writes the reply body to a file.
// Run as a child process (one per backend), because index.js picks its
// backend from the environment when it loads.
//
//   node compare/invoke-handler.js --bundle <dir> --out <file> --map <id> --layers 1,2,3
//
// The public key for the Authorization header is read from the variable
// named by --key-env (default COMPARE_PUBLIC_KEY). It is never printed.

const fs = require("fs");
const path = require("path");

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i === -1 ? fallback : process.argv[i + 1];
}

function event(body, key) {
	return {
		resource: "/{proxy+}",
		path: "/layer/geojson/get",
		httpMethod: "POST",
		headers: { "Content-Type": "application/json", Authorization: key },
		multiValueHeaders: {
			"Content-Type": ["application/json"],
			Authorization: [key],
		},
		queryStringParameters: null,
		multiValueQueryStringParameters: null,
		pathParameters: { proxy: "layer/geojson/get" },
		stageVariables: null,
		requestContext: {
			resourcePath: "/{proxy+}",
			httpMethod: "POST",
			path: "/public/layer/geojson/get",
			stage: "public",
			identity: { sourceIp: "127.0.0.1" },
		},
		body: JSON.stringify(body),
		isBase64Encoded: false,
	};
}

async function main() {
	const bundle = path.resolve(arg("--bundle"));
	const outDir = path.resolve(arg("--out"));
	const mapID = Number(arg("--map", "0"));
	const layers = String(arg("--layers", "")).split(",").filter(Boolean).map(Number);
	const key = process.env[arg("--key-env", "COMPARE_PUBLIC_KEY")];
	if (!key) throw new Error("The public key variable is not set.");

	const { handler } = require(path.join(bundle, "index.js"));
	fs.mkdirSync(outDir, { recursive: true });
	for (const layerID of layers) {
		const started = Date.now();
		const res = await handler(event({ mapID: mapID, layerID: layerID }, key), {
			getRemainingTimeInMillis: () => 30000,
			callbackWaitsForEmptyEventLoop: false,
		});
		const body = res.isBase64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
		fs.writeFileSync(path.join(outDir, layerID + ".json"), body);
		fs.writeFileSync(
			path.join(outDir, layerID + ".meta.json"),
			JSON.stringify({ statusCode: res.statusCode, ms: Date.now() - started, bytes: Buffer.byteLength(body) })
		);
	}
}

main().then(
	() => process.exit(0),
	(e) => {
		console.error("invoke-handler failed:", e.message);
		process.exit(1);
	}
);
