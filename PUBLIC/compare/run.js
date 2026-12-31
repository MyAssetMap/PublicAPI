"use strict";

// Old path vs new path, layer by layer.
//
//   node compare/run.js [--config compare/compare.local.json]
//
// The config file is local and untracked (see compare/compare.example.json).
// It holds no secrets: a source names the environment variables that carry
// keys, and those values are passed to child processes, never printed.
//
// Source modes:
//   handler  Invoke index.js's handler in-process from a bundle directory,
//            with that source's environment (PUBLIC_API_BACKEND=old|new, ...).
//   dir      Read saved replies, <dir>/<old layer id>.json.
//   http     POST <url>/layer/geojson/get with the key from `keyEnv`.
//   lambda   `aws lambda invoke` a function by name (e.g. the temporary
//            UAT test function), with the key from `keyEnv`.
//
// `checks` in the config adds pass/fail checks (see checks.js). Layers in
// `retired` are only checked for a successful empty reply from the new source.
//
// Output: <outDir>/<timestamp>/{old,new}/<layer>.json, report.md, report.json.

const fs = require("fs");
const os = require("os");
const path = require("path");
const https = require("https");
const { execFileSync } = require("child_process");

const { checkLayer, checkRetired, renderChecks } = require("./checks");
const { compareLayer, renderReport } = require("./diff");
const readJSON = require("./read-json");

const ROOT = path.join(__dirname, "..");

function arg(name, fallback) {
	const i = process.argv.indexOf(name);
	return i === -1 ? fallback : process.argv[i + 1];
}

function resolveEnv(spec) {
	// { "NAME": "literal" } or { "NAME": { "fromEnv": "OTHER" } }
	const out = {};
	for (const name of Object.keys(spec || {})) {
		const v = spec[name];
		if (v && typeof v === "object" && v.fromEnv) {
			if (process.env[v.fromEnv] == null) {
				throw new Error("Environment variable " + v.fromEnv + " is not set (needed for " + name + ").");
			}
			out[name] = process.env[v.fromEnv];
		} else {
			out[name] = String(v);
		}
	}
	return out;
}

function describe(source) {
	if (source.mode === "handler") {
		return "handler (" + (source.env && source.env.PUBLIC_API_BACKEND) + " backend, bundle " + source.bundle + ")";
	}
	if (source.mode === "dir") return "saved replies in " + source.dir;
	if (source.mode === "http") return "HTTP " + source.url;
	if (source.mode === "lambda") return "Lambda " + source.function + " (" + source.region + ")";
	return source.mode;
}

function fetchHandler(source, layers, mapID, outDir) {
	const keyEnv = source.keyEnv || "COMPARE_PUBLIC_KEY";
	if (!process.env[keyEnv]) throw new Error("Environment variable " + keyEnv + " is not set.");
	const env = Object.assign({}, process.env, resolveEnv(source.env));
	execFileSync(
		process.execPath,
		[
			path.join(__dirname, "invoke-handler.js"),
			"--bundle", path.resolve(ROOT, source.bundle),
			"--out", outDir,
			"--map", String(mapID),
			"--layers", layers.join(","),
			"--key-env", keyEnv,
		],
		{ env: env, stdio: ["ignore", "ignore", "inherit"] }
	);
}

function fetchDir(source, layers, outDir) {
	fs.mkdirSync(outDir, { recursive: true });
	for (const layer of layers) {
		const from = path.resolve(ROOT, source.dir, layer + ".json");
		if (fs.existsSync(from)) fs.copyFileSync(from, path.join(outDir, layer + ".json"));
	}
}

function postJSON(url, body, key) {
	return new Promise((resolve, reject) => {
		const payload = Buffer.from(JSON.stringify(body));
		const req = https.request(
			new URL(url),
			{
				method: "POST",
				headers: { "Content-Type": "application/json", Authorization: key, "Content-Length": payload.length },
				timeout: 60000,
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
			}
		);
		req.on("timeout", () => req.destroy(new Error("timeout")));
		req.on("error", (e) => reject(new Error("request failed: " + e.code)));
		req.end(payload);
	});
}

async function fetchHttp(source, layers, mapID, outDir) {
	const key = process.env[source.keyEnv || "COMPARE_PUBLIC_KEY"];
	if (!key) throw new Error("Environment variable " + (source.keyEnv || "COMPARE_PUBLIC_KEY") + " is not set.");
	fs.mkdirSync(outDir, { recursive: true });
	for (const layer of layers) {
		const body = await postJSON(source.url.replace(/\/+$/, "") + "/layer/geojson/get", { mapID: mapID, layerID: layer }, key);
		fs.writeFileSync(path.join(outDir, layer + ".json"), body);
	}
}

function fetchLambda(source, layers, mapID, outDir) {
	const key = process.env[source.keyEnv || "COMPARE_PUBLIC_KEY"];
	if (!key) throw new Error("Environment variable " + (source.keyEnv || "COMPARE_PUBLIC_KEY") + " is not set.");
	fs.mkdirSync(outDir, { recursive: true });
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "public-api-invoke-"));
	try {
		for (const layer of layers) {
			const eventFile = path.join(tmp, "event.json");
			const replyFile = path.join(tmp, "reply.json");
			const body = JSON.stringify({ mapID: mapID, layerID: layer });
			fs.writeFileSync(
				eventFile,
				JSON.stringify({
					resource: "/{proxy+}",
					path: "/layer/geojson/get",
					httpMethod: "POST",
					headers: { "Content-Type": "application/json", Authorization: key },
					multiValueHeaders: { "Content-Type": ["application/json"], Authorization: [key] },
					requestContext: { stage: "public", httpMethod: "POST", path: "/public/layer/geojson/get", identity: { sourceIp: "127.0.0.1" } },
					pathParameters: { proxy: "layer/geojson/get" },
					body: body,
					isBase64Encoded: false,
				}),
				{ mode: 0o600 }
			);
			const awsArgs = [
				"lambda", "invoke",
				"--function-name", source.function,
				"--region", source.region,
				"--cli-binary-format", "raw-in-base64-out",
				"--payload", "fileb://" + eventFile,
				replyFile,
			];
			if (source.profile) awsArgs.push("--profile", source.profile);
			execFileSync("aws", awsArgs, { stdio: ["ignore", "ignore", "inherit"] });
			const res = readJSON(replyFile);
			const out = res.isBase64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
			fs.writeFileSync(path.join(outDir, layer + ".json"), out == null ? JSON.stringify(res) : out);
			fs.rmSync(eventFile);
			fs.rmSync(replyFile);
		}
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

async function fetchSource(source, layers, mapID, outDir) {
	if (source.mode === "handler") return fetchHandler(source, layers, mapID, outDir);
	if (source.mode === "dir") return fetchDir(source, layers, outDir);
	if (source.mode === "http") return fetchHttp(source, layers, mapID, outDir);
	if (source.mode === "lambda") return fetchLambda(source, layers, mapID, outDir);
	throw new Error("Unknown source mode: " + source.mode);
}

function readReply(dir, layer) {
	const file = path.join(dir, layer + ".json");
	if (!fs.existsSync(file)) throw new Error("no reply saved");
	try {
		return JSON.parse(fs.readFileSync(file, "utf8"));
	} catch (e) {
		throw new Error("reply is not JSON");
	}
}

async function main() {
	const configPath = path.resolve(arg("--config", path.join(__dirname, "compare.local.json")));
	const config = readJSON(configPath);
	const layers = config.layers.map(Number);
	const retired = (config.retired || []).map(Number);
	const all = layers.concat(retired.filter((layer) => !layers.includes(layer)));
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const runDir = path.resolve(ROOT, config.outDir || "compare/out", stamp);
	const oldDir = path.join(runDir, "old");
	const newDir = path.join(runDir, "new");

	let results;
	try {
		await fetchSource(config.old, layers, config.mapID, oldDir);
		await fetchSource(config.new, all, config.mapID, newDir);

		const options = {
			matchKeys: config.matchKeys,
			redact: config.redact ? new RegExp(config.redact, "i") : undefined,
			tolerance: config.tolerance,
		};
		results = all.map((layer) => {
			try {
				if (retired.includes(layer)) return { layer: layer, checks: checkRetired(readReply(newDir, layer)) };
				const oldReply = readReply(oldDir, layer);
				const newReply = readReply(newDir, layer);
				return {
					layer: layer,
					result: compareLayer(oldReply, newReply, options),
					checks: config.checks ? checkLayer(oldReply, newReply, config.checks) : undefined,
				};
			} catch (e) {
				return { layer: layer, error: e.message };
			}
		});

		const meta = {
			generatedAt: new Date().toISOString(),
			oldSource: describe(config.old),
			newSource: describe(config.new),
			note: config.note,
		};
		const compared = results.filter((r) => r.result || r.error);
		const checked = config.checks || retired.length ? renderChecks(results) : "";
		fs.writeFileSync(path.join(runDir, "report.md"), renderReport(compared, meta) + checked);
		fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify({ meta: meta, results: results }, null, 2));
	} finally {
		// Replies hold customer data: remove them even when a fetch failed.
		if (config.keepReplies === false) {
			fs.rmSync(oldDir, { recursive: true, force: true });
			fs.rmSync(newDir, { recursive: true, force: true });
		}
	}

	for (const r of results) {
		const verdict = r.error ? "ERROR " + r.error : r.result ? r.result.verdict : "retired";
		const checks = r.checks ? ", checks " + (r.checks.passed ? "PASS" : "FAIL (" + r.checks.failed.length + ")") : "";
		console.log("layer " + r.layer + ": " + verdict + checks);
	}
	console.log("report: " + path.join(runDir, "report.md"));
	const bad = results.filter(
		(r) => r.error || (r.result && r.result.verdict === "DIFFERS") || (r.checks && !r.checks.passed)
	).length;
	return bad ? 1 : 0;
}

main().then(
	(code) => process.exit(code),
	(e) => {
		console.error("compare failed:", e.message);
		process.exit(2);
	}
);
