"use strict";

// Compares two public-API replies for one layer (old path vs new path):
// wrapper fields, feature counts, property keys and values, geometry.
// Values of keys matching `redact` never appear in the output.

const DEFAULT_MATCH_KEYS = ["id", "mamid"];
const DEFAULT_REDACT = /homeowner|email|phone|owner_name|^name$/i;
const MAX_EXAMPLES = 3;

function typeOf(v) {
	if (v === null) return "null";
	if (Array.isArray(v)) return "array";
	return typeof v;
}

function features(reply) {
	const data = reply && reply.data;
	return data && Array.isArray(data.features) ? data.features : [];
}

function compareWrapper(oldReply, newReply) {
	const diffs = [];
	const pick = (r) => ({
		topKeys: r ? Object.keys(r).join(",") : "(no reply)",
		success: r ? r.success : undefined,
		message: r ? r.message : undefined,
		dataType: r && r.data ? r.data.type : undefined,
		dataKeys: r && r.data && typeof r.data === "object" ? Object.keys(r.data).join(",") : "",
	});
	const a = pick(oldReply);
	const b = pick(newReply);
	for (const k of Object.keys(a)) {
		if (a[k] !== b[k]) diffs.push({ field: k, old: a[k], new: b[k] });
	}
	return diffs;
}

function uniqueIndex(list, key) {
	const index = new Map();
	for (const f of list) {
		const v = f.properties ? f.properties[key] : undefined;
		if (v === null || v === undefined || v === "") return null;
		const k = String(v);
		if (index.has(k)) return null;
		index.set(k, f);
	}
	return index;
}

function chooseMatchKey(oldList, newList, keys) {
	for (const key of keys) {
		const a = uniqueIndex(oldList, key);
		const b = uniqueIndex(newList, key);
		if (!a || !b) continue;
		let overlap = 0;
		for (const k of a.keys()) if (b.has(k)) overlap += 1;
		if (overlap > 0) return { key: key, old: a, new: b, overlap: overlap };
	}
	return null;
}

function coordDelta(a, b) {
	if (typeof a === "number" && typeof b === "number") return { ok: true, max: Math.abs(a - b) };
	if (Array.isArray(a) && Array.isArray(b) && a.length === b.length) {
		let max = 0;
		for (let i = 0; i < a.length; i += 1) {
			const d = coordDelta(a[i], b[i]);
			if (!d.ok) return d;
			if (d.max > max) max = d.max;
		}
		return { ok: true, max: max };
	}
	return { ok: false, max: Infinity };
}

function geometryDelta(a, b) {
	if (!a || !b) return { sameType: a === b, ok: a === b, max: a === b ? 0 : Infinity };
	if (a.type !== b.type) return { sameType: false, ok: false, max: Infinity };
	if (a.type === "GeometryCollection") {
		const ga = a.geometries || [];
		const gb = b.geometries || [];
		if (ga.length !== gb.length) return { sameType: true, ok: false, max: Infinity };
		let max = 0;
		for (let i = 0; i < ga.length; i += 1) {
			const d = geometryDelta(ga[i], gb[i]);
			if (!d.ok) return d;
			max = Math.max(max, d.max);
		}
		return { sameType: true, ok: true, max: max };
	}
	const d = coordDelta(a.coordinates, b.coordinates);
	return { sameType: true, ok: d.ok, max: d.max };
}

// Counters and examples are keyed by names from the data, so they have no
// prototype: a key such as "__proto__" or "constructor" is an ordinary entry.
function dictionary() {
	return Object.create(null);
}

function has(object, key) {
	return Object.prototype.hasOwnProperty.call(object, key);
}

// Differences outside `properties` and `geometry`, which have their own rules.
function bumpFeatureFields(map, a, b) {
	for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
		if (k === "properties" || k === "geometry") continue;
		const same =
			has(a, k) && has(b, k) && JSON.stringify(a[k]) === JSON.stringify(b[k]);
		if (!same) bump(map, k);
	}
}

function bump(map, key) {
	map[key] = (map[key] || 0) + 1;
}

// options: { matchKeys?, redact?: RegExp, tolerance?: number }
function compareLayer(oldReply, newReply, options) {
	options = options || {};
	const redact = options.redact || DEFAULT_REDACT;
	const tolerance = options.tolerance === undefined ? 1e-9 : options.tolerance;
	const oldList = features(oldReply);
	const newList = features(newReply);

	const result = {
		wrapper: compareWrapper(oldReply, newReply),
		counts: { old: oldList.length, new: newList.length },
		geometryTypes: { old: dictionary(), new: dictionary() },
		matchKey: null,
		matched: 0,
		unmatched: { old: 0, new: 0 },
		featureLevelKeys: { old: dictionary(), new: dictionary() },
		featureLevelMismatches: dictionary(),
		keysOnlyOld: dictionary(),
		keysOnlyNew: dictionary(),
		keyOrderDiffers: 0,
		featureOrderSame: true,
		valueMismatches: dictionary(),
		typeChanges: dictionary(),
		examples: dictionary(),
		mamidEqual: 0,
		geometry: { typeMismatch: 0, shapeMismatch: 0, overTolerance: 0, maxDelta: 0 },
	};

	oldList.forEach((f) => {
		bump(result.geometryTypes.old, f.geometry ? f.geometry.type : "null");
		bump(result.featureLevelKeys.old, Object.keys(f).join(","));
	});
	newList.forEach((f) => {
		bump(result.geometryTypes.new, f.geometry ? f.geometry.type : "null");
		bump(result.featureLevelKeys.new, Object.keys(f).join(","));
	});

	const matchKeys = (options.matchKeys || DEFAULT_MATCH_KEYS).slice();
	const match = chooseMatchKey(oldList, newList, matchKeys);
	let pairs = [];
	if (match) {
		result.matchKey = match.key;
		for (const [k, f] of match.old) {
			if (match.new.has(k)) pairs.push([f, match.new.get(k)]);
			else result.unmatched.old += 1;
		}
		for (const k of match.new.keys()) if (!match.old.has(k)) result.unmatched.new += 1;
	} else {
		result.matchKey = "(position)";
		const n = Math.min(oldList.length, newList.length);
		for (let i = 0; i < n; i += 1) pairs.push([oldList[i], newList[i]]);
		result.unmatched.old = oldList.length - n;
		result.unmatched.new = newList.length - n;
	}
	result.matched = pairs.length;
	if (match) {
		const keyOf = (f) => String(f.properties[match.key]);
		const shared = new Set(pairs.map((p) => keyOf(p[0])));
		const a = oldList.map(keyOf).filter((k) => shared.has(k));
		const b = newList.map(keyOf).filter((k) => shared.has(k));
		result.featureOrderSame = a.join("\u0000") === b.join("\u0000");
	}

	for (const [a, b] of pairs) {
		bumpFeatureFields(result.featureLevelMismatches, a, b);
		const pa = a.properties || {};
		const pb = b.properties || {};
		const ka = Object.keys(pa);
		const kb = Object.keys(pb);
		if (ka.join("\u0000") !== kb.join("\u0000")) result.keyOrderDiffers += 1;
		for (const k of ka) if (!has(pb, k)) bump(result.keysOnlyOld, k);
		for (const k of kb) if (!has(pa, k)) bump(result.keysOnlyNew, k);
		for (const k of ka) {
			if (!has(pb, k)) continue;
			if (k === "mamid") {
				if (pa[k] === pb[k]) result.mamidEqual += 1;
				continue;
			}
			if (pa[k] === pb[k]) continue;
			if (JSON.stringify(pa[k]) === JSON.stringify(pb[k])) continue;
			bump(result.valueMismatches, k);
			if (typeOf(pa[k]) !== typeOf(pb[k])) bump(result.typeChanges, k + ": " + typeOf(pa[k]) + " -> " + typeOf(pb[k]));
			const list = result.examples[k] || (result.examples[k] = []);
			if (list.length < MAX_EXAMPLES) {
				list.push(
					redact.test(k)
						? { old: "[redacted " + typeOf(pa[k]) + "]", new: "[redacted " + typeOf(pb[k]) + "]" }
						: { old: pa[k], new: pb[k] }
				);
			}
		}
		const g = geometryDelta(a.geometry, b.geometry);
		if (!g.sameType) result.geometry.typeMismatch += 1;
		else if (!g.ok) result.geometry.shapeMismatch += 1;
		else {
			if (g.max > tolerance) result.geometry.overTolerance += 1;
			if (g.max > result.geometry.maxDelta) result.geometry.maxDelta = g.max;
		}
	}

	const clean =
		result.wrapper.length === 0 &&
		result.counts.old === result.counts.new &&
		result.unmatched.old === 0 &&
		result.unmatched.new === 0 &&
		Object.keys(result.keysOnlyOld).length === 0 &&
		Object.keys(result.keysOnlyNew).length === 0 &&
		Object.keys(result.valueMismatches).length === 0 &&
		Object.keys(result.featureLevelMismatches).length === 0 &&
		result.geometry.typeMismatch === 0 &&
		result.geometry.shapeMismatch === 0 &&
		result.geometry.overTolerance === 0 &&
		JSON.stringify(result.featureLevelKeys.old) === JSON.stringify(result.featureLevelKeys.new);
	const mamidSame = result.mamidEqual === result.matched;
	const notes = [];
	if (!mamidSame) notes.push("mamid");
	if (result.keyOrderDiffers > 0) notes.push("property order");
	if (!result.featureOrderSame) notes.push("feature order");
	result.verdict = !clean ? "DIFFERS" : notes.length ? "SAME except " + notes.join(", ") : "SAME";
	return result;
}

function fmtCounts(obj) {
	const keys = Object.keys(obj);
	if (keys.length === 0) return "none";
	return keys.map((k) => "`" + k + "` " + obj[k]).join(", ");
}

function renderReport(results, meta) {
	const lines = [];
	lines.push("# Public API: old path vs new path");
	lines.push("");
	lines.push("- Generated: " + meta.generatedAt);
	lines.push("- Old source: " + meta.oldSource);
	lines.push("- New source: " + meta.newSource);
	if (meta.note) lines.push("- Note: " + meta.note);
	lines.push("");
	lines.push("| Layer | Verdict | Features old/new | Matched on | Unmatched old/new | Value diffs | Geometry max delta | mamid equal |");
	lines.push("|---|---|---|---|---|---|---|---|");
	for (const r of results) {
		if (r.error) {
			lines.push("| " + r.layer + " | ERROR | | | | " + r.error + " | | |");
			continue;
		}
		const c = r.result;
		const diffs = Object.values(c.valueMismatches).reduce((s, n) => s + n, 0);
		lines.push(
			"| " + r.layer + " | " + c.verdict + " | " + c.counts.old + " / " + c.counts.new +
				" | " + c.matchKey + " | " + c.unmatched.old + " / " + c.unmatched.new +
				" | " + diffs + " | " + c.geometry.maxDelta.toExponential(2) +
				" | " + c.mamidEqual + " / " + c.matched + " |"
		);
	}
	for (const r of results) {
		if (r.error) continue;
		const c = r.result;
		lines.push("");
		lines.push("## Layer " + r.layer + ": " + c.verdict);
		lines.push("");
		if (c.wrapper.length) {
			lines.push("- Wrapper differences:");
			c.wrapper.forEach((w) =>
				lines.push("  - `" + w.field + "`: old " + JSON.stringify(w.old) + ", new " + JSON.stringify(w.new))
			);
		} else lines.push("- Wrapper (`success`, `message`, `data.type`, keys): same");
		lines.push("- Geometry types: old " + fmtCounts(c.geometryTypes.old) + "; new " + fmtCounts(c.geometryTypes.new));
		lines.push("- Feature-level keys: old " + fmtCounts(c.featureLevelKeys.old) + "; new " + fmtCounts(c.featureLevelKeys.new));
		lines.push("- Feature-level value mismatches: " + fmtCounts(c.featureLevelMismatches));
		lines.push("- Property keys only in old: " + fmtCounts(c.keysOnlyOld));
		lines.push("- Property keys only in new: " + fmtCounts(c.keysOnlyNew));
		lines.push("- Features whose property key order differs: " + c.keyOrderDiffers);
		lines.push("- Feature order: " + (c.featureOrderSame ? "same" : "differs (the new path returns features in feature_id order)"));
		lines.push("- Value mismatches by key: " + fmtCounts(c.valueMismatches));
		lines.push("- Type changes: " + fmtCounts(c.typeChanges));
		for (const k of Object.keys(c.examples)) {
			lines.push("  - `" + k + "` e.g. " + c.examples[k].map((e) => JSON.stringify(e.old) + " -> " + JSON.stringify(e.new)).join("; "));
		}
		lines.push(
			"- Geometry: " + c.geometry.typeMismatch + " type mismatches, " + c.geometry.shapeMismatch +
				" shape mismatches, " + c.geometry.overTolerance + " over tolerance, max delta " +
				c.geometry.maxDelta.toExponential(2)
		);
		lines.push("- `mamid` equal on " + c.mamidEqual + " of " + c.matched + " matched features (expected to differ until the id map is supplied)");
	}
	lines.push("");
	return lines.join("\n");
}

module.exports = { compareLayer, renderReport, DEFAULT_MATCH_KEYS, DEFAULT_REDACT };
