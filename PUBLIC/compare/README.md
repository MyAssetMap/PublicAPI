# Old path vs new path

`run.js` fetches each layer from an old source and a new source, compares
the replies and writes a report. Nothing secret is in its config: sources
name the environment variables that hold keys, and keys are passed to child
processes, never printed. Replies hold customer data (homeowner names and
emails), so everything goes under `compare/out/` (untracked) or a directory
you choose; the report's value examples are redacted for keys matching
`redact`.

What it compares, per layer:

- the wrapper: `success`, `message`, `data.type`, top-level and `data` keys;
- feature counts, geometry types, and feature-level keys and values (a
  feature-level `id` on one side only is a difference);
- features matched on the first of `matchKeys` that is filled in and unique on
  both sides and shared by at least one feature (default `id`, then `mamid`; add
  a customer key such as a lot code), else by position; then per feature: keys
  only on one side, key order, value and type differences (with redacted examples), `mamid`;
- geometry type, shape, and the largest coordinate difference
  (tolerance 1e-9 by default);
- feature order.

With `checks` in the config it also gives each layer a PASS or FAIL, for a
caller that stores what it reads and finds it again by the layer's own `id`
attribute (`checks.js`):

- `idKey` (default `id`): every old id is still there, and no id is blank (0
  counts as blank), repeated or not a whole number;
- `mamid`: unchanged on matched features, unique, at most 2147483647. This
  needs the feature id map;
- every `mamid` of the old reply is in the new one, whatever the feature's `id`.
  "old `mamid` not in the new reply" usually means a moved feature is missing
  from the id map. "`mamid` changed" can't show that for a feature whose `id` is
  blank or changed. A feature deleted between the two reads fails here too, so
  both sides must come from the same data. A pass does not prove the map right:
  it can't tell that an entry points at the wrong feature
  (`newSystem/README.md` says how to make and count the map);
- `requiredKeys`: names the caller reads are still sent (one that is in neither
  reply is only noted);
- `requiredKeys` and `unchangedKeys` (every old field but `mamid` when neither
  is given): a field that was never null is still never null. Empty text that
  became `null` fails here;
- shapes: none newly null, in several parts or of another type. A `Polygon`
  that became a one-part `MultiPolygon` passes;
- `unchangedKeys`: the text of these fields (dates, statuses) is the same on
  matched features; blank text and `null` count as equal.

Layers in `retired` are asked of the new source only, and must answer success
with an empty list. The field names a customer's caller reads belong in the
untracked local config, not in the repo.

Verdicts: `SAME`, `SAME except …` (mamid, property order, feature order) or
`DIFFERS`. The exit code is 1 if any layer differs, failed or did not pass its
checks.

## Sources

| Mode | Use |
|---|---|
| `handler` | Runs `index.js`'s handler in-process from a bundle directory, with that source's environment. |
| `dir` | Saved replies, `<dir>/<old layer id>.json`. |
| `http` | A deployed API Gateway URL (`<url>/layer/geojson/get`) with the key from `keyEnv`. |
| `lambda` | `aws lambda invoke` on a function, e.g. the temporary UAT test function. |

## Offline run against the fake new API

```bash
# 1. The deployed bundle (read-only), saved outside the repo:
url=$(aws lambda get-function --function-name <live function> --query Code.Location --output text)
curl -s -o /tmp/pub/deployed.zip "$url"; unset url

# 2. A credential-free bundle: deployed node_modules + this branch + stubs
compare/make-offline-bundle.sh /tmp/pub/deployed.zip /tmp/pub/bundle

# 3. Fake new-API data from saved old replies (/tmp/pub/old/<layer>.json),
#    simulating the move: new int64 ids, mamid dropped, nulls left out,
#    numbers and "$1,234.00" prices typed, field names normalized, mam_*
#    intrinsics. Its layer map carries the formats and renames for this.
node compare/make-fake-data.js --old /tmp/pub/old --out /tmp/pub/fake

# 4. Start the fake (prints its URL) and run the comparison
export FAKE_API_KEY=$(openssl rand -hex 32) COMPARE_PUBLIC_KEY=$(openssl rand -hex 16)
node compare/fake-new-api.js --data /tmp/pub/fake/fake-api-data --org 1 &
node compare/run.js --config compare/compare.local.json   # from compare.example.json
kill %1
```

In the offline bundle, the old path is `compare/offline-stubs/tools/tiles.js`
reading `OLD_SNAPSHOT_DIR`, so `handler` mode exercises `index.js` on both
backends.

## Generating the layer map

`make-layer-map.js` writes the map the Lambda reads (format in
`newSystem/README.md`) from saved replies and an old → new layer id map:

```bash
# /tmp/pub/ids.json: { "101": 9001, "102": 9002 }
# /tmp/pub/old/<old layer id>.json: saved old replies
# /tmp/pub/new/<old layer id>.json: optional, replies of the new path run with a
#   map that has no renames yet (a run's <outDir>/<timestamp>/new folder)
node compare/make-layer-map.js --old /tmp/pub/old --layer-map-in /tmp/pub/ids.json \
  --new /tmp/pub/new --out /tmp/pub/map        # writes /tmp/pub/map/layer-map.json
```

- **Keys:** the old reply's order.
- **`number`:** every value of the field is a JSON number.
- **`currency`:** at least as many values are `$` text as plain numbers. The script
  prints how many amounts will still be written differently, plain number text
  such as `1.50` (`1.5`) included.
- **Renames:** the old name has no value in the new reply, and its normalized name
  is there as an extra field. Without `--new` the likely renames are only printed.
  When several old fields normalize to one name (`foo` and `foo_`), the script
  can't tell which got the suffix: it prints them, and you add `rename` by hand.
  Renames already in `--layer-map-in` are kept.

It prints field names and counts, never values. The default `--out` is
`compare/out/` (untracked). The map holds a customer's field names: never commit
it.

## Against UAT

Once MAM-2084 PR 2 is on UAT and there is a UAT API key for the organization: build the temp
bundle and function (`deploy/README.md`), then compare with
`"old": { "mode": "dir", ... }` (replies saved from the live API) or
`"old": { "mode": "http", ... }`, and
`"new": { "mode": "lambda", "function": "myassetmap-api-public-uat-test", "region": "us-east-1", "keyEnv": "COMPARE_TEST_KEY" }`.

## The fake new API

`fake-new-api.js` follows the documented feature search contract
(`docs/api-guide/features-search.md` and the OpenAPI `FeatureSearchRequest`,
`FeatureSearchResponse` and `Feature` schemas in myassetmap-api) and the key
header MAM-2084 PR 2 plans (`Authorization: Bearer`). It implements the
request subset this Lambda sends (sort by `feature_id`, `limit`, `offset`,
`feature_id` `equals` / `greaterThan` / `in`) and answers
`400 invalid_filter` to any other filter or sort, and to a `limit` or `offset`
out of range.
