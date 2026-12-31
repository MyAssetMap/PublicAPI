"use strict";

// Pass/fail checks for a caller that stores what it reads, on top of diff.js's
// list of differences. Such a caller finds a stored feature by the layer's own
// id attribute, so an id that is lost, blank or used twice loses a feature
// there even when everything else is the same.
//
// `options` is the config's `checks` (compare/compare.example.json):
//   idKey          The id attribute (default "id").
//   requiredKeys   Attribute names the caller reads.
//   unchangedKeys  Attributes whose text must not change (dates, statuses).
//
// Results hold names, counts and a few ids or `mamid`s, never another value.

const { MAMID, MAX_MAMID } = require("../newSystem/reshape");

const MAX_IDS = 3;
const POLYGONS = ["polygon", "multi-part"];

function blank(value) {
	return value === null || value === undefined || String(value).trim() === "";
}

// 0 counts as blank: many callers read it as "no id".
function idOf(feature, idKey) {
	const value = (feature.properties || {})[idKey];
	return blank(value) || Number(value) === 0 ? null : String(value);
}

function list(reply) {
	return reply && reply.success === true && reply.data && Array.isArray(reply.data.features)
		? reply.data.features
		: null;
}

// True when any ring of a polygon is not empty: `[[]]` is as empty as `[]`.
function drawn(rings) {
	return Array.isArray(rings) && rings.some((ring) => Array.isArray(ring) && ring.length > 0);
}

function shapeOf(geometry) {
	if (!geometry) return "null";
	if (geometry.type === "GeometryCollection") return geometry.type;
	const parts = geometry.coordinates;
	if (!Array.isArray(parts) || parts.length === 0) return "null";
	if (geometry.type === "Polygon") return drawn(parts) ? "polygon" : "null";
	if (geometry.type !== "MultiPolygon") return geometry.type;
	if (!parts.some(drawn)) return "null";
	return parts.length > 1 ? "multi-part" : "polygon";
}

function repeats(values) {
	const seen = new Set();
	const again = new Set();
	for (const v of values) {
		if (seen.has(v)) again.add(v);
		seen.add(v);
	}
	return again;
}

function byId(features, idKey) {
	const index = new Map();
	for (const f of features) {
		const id = idOf(f, idKey);
		if (id !== null && !index.has(id)) index.set(id, f);
	}
	return index;
}

function checkIds(add, oldList, newList, idKey) {
	const ids = (features) => features.map((f) => idOf(f, idKey)).filter((id) => id !== null);
	const oldIds = ids(oldList);
	const newIds = ids(newList);
	const inNew = new Set(newIds);
	const field = "`" + idKey + "`";
	add(field + " in the old reply only", [...new Set(oldIds)].filter((id) => !inNew.has(id)));
	add(field + " blank", newList.length - newIds.length, oldList.length - oldIds.length);
	add(field + " used more than once", [...repeats(newIds)], repeats(oldIds).size);
	const odd = (values) => values.filter((id) => !/^[1-9][0-9]*$/.test(id));
	add(field + " not a whole number", odd(newIds), odd(oldIds).length);
}

function checkMamids(add, pairs, oldList, newList) {
	const mamid = (f) => (f.properties || {})[MAMID];
	const values = newList.map(mamid);
	add(
		"`mamid` not a whole number up to " + MAX_MAMID,
		values.filter((v) => !Number.isInteger(v) || v < 0 || v > MAX_MAMID).length
	);
	add("`mamid` used more than once", repeats(values).size);
	add(
		"`mamid` changed",
		pairs.filter(([, a, b]) => mamid(a) !== mamid(b)).map(([id]) => id)
	);
	// Needs no `id`, so a feature with a blank one counts too. It finds an old
	// number that is gone, usually a gap in the feature id map. It can't tell that
	// a map entry points at the wrong feature.
	const inNew = new Set(values);
	add("old `mamid` not in the new reply", [...new Set(oldList.map(mamid))].filter((v) => !inNew.has(v)));
}

function checkKeys(add, note, oldList, newList, keys) {
	const has = (f, key) => Object.prototype.hasOwnProperty.call(f.properties || {}, key);
	for (const key of keys) {
		const without = newList.filter((f) => !has(f, key)).length;
		if (without === 0) continue;
		// Never in the old reply either: the caller already does without it.
		if (oldList.some((f) => has(f, key))) add("`" + key + "` missing", without);
		else note("`" + key + "` is in neither reply");
	}
}

function checkNulls(add, oldList, newList, keys) {
	const isNull = (f, key) => (f.properties || {})[key] == null;
	for (const key of keys) {
		if (oldList.length === 0 || oldList.some((f) => isNull(f, key))) continue;
		add("`" + key + "` was never null and now is", newList.filter((f) => isNull(f, key)).length);
	}
}

function checkShapes(add, pairs, oldList, newList) {
	const oldShape = new Map(pairs.map(([, a, b]) => [b, shapeOf(a.geometry)]));
	const layerShapes = new Set(oldList.map((f) => shapeOf(f.geometry)));
	const counts = { "null": 0, "multi-part": 0, "another type": 0 };
	for (const f of newList) {
		const shape = shapeOf(f.geometry);
		const before = oldShape.get(f);
		if (shape === before) continue;
		if (shape === "null" || shape === "multi-part") counts[shape] += 1;
		else if (before === undefined ? !layerShapes.has(shape) : !(shape === "polygon" && POLYGONS.includes(before))) {
			counts["another type"] += 1;
		}
	}
	add("shape newly null or empty", counts["null"]);
	add("shape newly in several parts", counts["multi-part"]);
	add("shape newly of another type", counts["another type"]);
}

// Returns { passed, ran: <number of checks>, failed: [{ name, count, old?, ids }], notes }.
function checkLayer(oldReply, newReply, options) {
	const idKey = options.idKey || "id";
	const required = options.requiredKeys || [];
	const unchanged = options.unchangedKeys || [];
	const failed = [];
	const notes = [];
	let ran = 0;
	const add = (name, found, old) => {
		ran += 1;
		const ids = Array.isArray(found) ? found : [];
		const count = Array.isArray(found) ? found.length : found;
		if (count > 0) failed.push({ name, count, old, ids: ids.slice(0, MAX_IDS) });
	};
	const done = () => ({ passed: failed.length === 0, ran, failed, notes });

	const oldList = list(oldReply);
	const newList = list(newReply);
	add("old reply without a feature list", oldList ? 0 : 1);
	add("new reply without a feature list", newList ? 0 : 1);
	if (!oldList || !newList) return done();

	const oldById = byId(oldList, idKey);
	const newById = byId(newList, idKey);
	const pairs = [...oldById].filter(([id]) => newById.has(id)).map(([id, f]) => [id, f, newById.get(id)]);

	checkIds(add, oldList, newList, idKey);
	checkMamids(add, pairs, oldList, newList);
	checkKeys(add, (text) => notes.push(text), oldList, newList, new Set([idKey, ...required, ...unchanged]));
	const named = [...required, ...unchanged];
	const everyOldKey = oldList.flatMap((f) => Object.keys(f.properties || {}));
	checkNulls(add, oldList, newList, new Set((named.length ? named : everyOldKey).filter((k) => k !== MAMID)));
	checkShapes(add, pairs, oldList, newList);
	for (const key of new Set(unchanged)) {
		const text = (f) => (blank(f.properties[key]) ? "" : String(f.properties[key]));
		add("`" + key + "` changed", pairs.filter(([, a, b]) => text(a) !== text(b)).map(([id]) => id));
	}
	const added = newList.filter((f) => !oldById.has(idOf(f, idKey))).length;
	if (added) notes.push(added + " features only in the new reply");
	return done();
}

// A retired layer must answer success with an empty list.
function checkRetired(newReply) {
	const features = list(newReply);
	const failed = [];
	if (!features) failed.push({ name: "retired layer does not answer success with a list", count: 1, ids: [] });
	else if (features.length) failed.push({ name: "retired layer has features", count: features.length, ids: [] });
	return { passed: failed.length === 0, ran: 1, failed, notes: ["retired: only the empty reply is checked"] };
}

function renderChecks(results) {
	const lines = ["", "# Checks", ""];
	for (const r of results) {
		if (!r.checks) {
			lines.push("- Layer " + r.layer + ": NOT CHECKED (" + (r.error || "no result") + ")");
			continue;
		}
		const { passed, ran, failed, notes } = r.checks;
		lines.push("- Layer " + r.layer + ": " + (passed ? "PASS" : "FAIL") + " (" + ran + " checks)");
		for (const f of failed) {
			lines.push(
				"  - " + f.name + ": " + f.count +
					(f.old === undefined ? "" : " (old reply: " + f.old + ")") +
					(f.ids.length ? ", e.g. " + f.ids.map((id) => JSON.stringify(id)).join(", ") : "")
			);
		}
		notes.forEach((n) => lines.push("  - note: " + n));
	}
	lines.push("");
	return lines.join("\n");
}

module.exports = { checkLayer, checkRetired, renderChecks, shapeOf };
