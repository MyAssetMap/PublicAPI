"use strict";

// A minimal client for the new API's feature search, written against
// Node's http/https modules so it runs on any Lambda Node runtime.
//
//   POST {base}/api/orgs/{org_id}/layers/{layer_id}/features/search
//   Authorization: Bearer <API key>        (MAM-2084 PR 2's key path)
//
// The walk is the one agreed for this Lambda (MAM-2084, design rev 3.2):
// sort by feature_id ascending, limit 1000, and each later page adds a
// `feature_id greaterThan <last id>` filter. It stops at a short page.
// That walk always takes the API's bounded read path.

const http = require("http");
const https = require("https");

const USER_AGENT = "myassetmap-public-api-lambda";
const MAX_PAGES = 1000;

class NewApiError extends Error {
	constructor(message, status, code) {
		super(message);
		this.status = status;
		this.code = code;
	}
}

// The headers that carry secrets. The Vercel one lets UAT test calls through
// Deployment Protection, and is sent only when its setting is present.
function secretHeaders(options) {
	const headers = { Authorization: "Bearer " + options.apiKey };
	if (options.vercelBypassSecret) {
		headers["x-vercel-protection-bypass"] = options.vercelBypassSecret;
	}
	return headers;
}

// Redirects are never followed (Node's http/https do not), so the secret
// headers only ever reach the configured host. A 3xx is an API error.
function postJSON(url, body, options) {
	return new Promise((resolve, reject) => {
		const target = new URL(url);
		const transport = target.protocol === "http:" ? http : https;
		const payload = Buffer.from(JSON.stringify(body));
		const req = transport.request(
			target,
			{
				method: "POST",
				headers: Object.assign(secretHeaders(options), {
					"Content-Type": "application/json",
					Accept: "application/json",
					"Content-Length": payload.length,
					"User-Agent": USER_AGENT,
				}),
				timeout: options.timeoutMs,
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					let json = null;
					try {
						json = text === "" ? null : JSON.parse(text);
					} catch (e) {
						json = null;
					}
					resolve({ status: res.statusCode, headers: res.headers, json: json });
				});
				res.on("error", reject);
			}
		);
		req.on("timeout", () => {
			req.destroy(new NewApiError("The new API did not answer in time.", 0, "timeout"));
		});
		req.on("error", (e) => {
			if (e instanceof NewApiError) return reject(e);
			reject(new NewApiError("Could not reach the new API: " + e.code, 0, "network"));
		});
		req.end(payload);
	});
}

function sleep(ms) {
	return new Promise((r) => setTimeout(r, ms));
}

async function searchPage(options, body) {
	const url =
		options.baseUrl +
		"/api/orgs/" +
		options.orgId +
		"/layers/" +
		options.layerId +
		"/features/search";
	let response = await postJSON(url, body, options);
	// 503 search_busy is retry-safe; the agreed walk should never see it,
	// but one bounded retry costs nothing.
	if (response.status === 503) {
		const after = Math.min(Number(response.headers["retry-after"]) || 2, 5);
		await sleep(after * 1000);
		response = await postJSON(url, body, options);
	}
	if (response.status !== 200 || !response.json || !Array.isArray(response.json.rows)) {
		const code = response.json && typeof response.json.error === "string"
			? response.json.error
			: "unexpected_response";
		throw new NewApiError(
			"The new API answered " + response.status + " (" + code + ").",
			response.status,
			code
		);
	}
	return response.json;
}

// Reads every live feature of one layer. options: { baseUrl, orgId, layerId,
// apiKey, vercelBypassSecret?, pageSize, timeoutMs }. Returns the rows in
// feature_id order.
async function fetchAllFeatures(options) {
	const pageSize = options.pageSize || 1000;
	const rows = [];
	let lastId = null;
	for (let page = 0; page < MAX_PAGES; page += 1) {
		const body = {
			sort: { key: "feature_id", direction: "asc" },
			limit: pageSize,
		};
		if (lastId !== null) {
			// Sent as a string: feature ids are int64.
			body.filters = [
				{ key: "feature_id", operator: "greaterThan", value: String(lastId) },
			];
		}
		const result = await searchPage(options, body);
		for (const row of result.rows) {
			if (!Number.isSafeInteger(row.feature_id)) {
				throw new NewApiError("A feature_id is not a safe integer.", 200, "bad_feature_id");
			}
			if (lastId !== null && row.feature_id <= lastId) {
				throw new NewApiError("Feature ids did not increase across pages.", 200, "bad_order");
			}
			lastId = row.feature_id;
			rows.push(row);
		}
		if (result.rows.length < pageSize) return rows;
	}
	throw new NewApiError("The layer has more pages than the walk allows.", 200, "too_many_pages");
}

// Reads one feature by its new feature_id. Returns [] or [row].
async function fetchFeature(options, featureId) {
	const result = await searchPage(options, {
		filters: [{ key: "feature_id", operator: "equals", value: String(featureId) }],
		limit: 1,
	});
	return result.rows;
}

module.exports = { NewApiError, fetchAllFeatures, fetchFeature, postJSON };
