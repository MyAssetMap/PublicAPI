# Old path vs new path

`run.js` fetches each layer from an old source and a new source, compares
the replies and writes a report. Nothing secret is in its config: sources
name the environment variables that hold keys, and keys are passed to child
processes, never printed. Replies hold customer data (homeowner names and
emails), so everything goes under `compare/out/` (untracked) or a directory
you choose; the report redacts values of keys matching `redact`.

What it compares, per layer:

- the wrapper: `success`, `message`, `data.type`, top-level and `data` keys;
- feature counts, geometry types, and feature-level keys and values (`id` must
  be absent);
- features matched on the first of `matchKeys` that is unique on both sides
  (default `id`, then `mamid`; add a customer key such as a lot code), then per feature: keys only on one side,
  key order, value and type differences (with redacted examples), `mamid`;
- geometry type, shape, and the largest coordinate difference
  (tolerance 1e-9 by default);
- feature order.

Verdicts: `SAME`, `SAME except …` (mamid, property order, feature order) or
`DIFFERS`. The exit code is 1 if any layer differs or failed.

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
#    numbers typed, mam_* intrinsics. --currency also turns "$1,234.00" into numbers.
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
`feature_id` `equals` / `greaterThan` / `in`) and fails closed with
`400 invalid_filter` on anything else, as the real route does.
