# New-system path for `POST /layer/geojson/get`

The public API keeps its URL, its key check and its reply. Behind a switch,
it can read layers from the new MyAssetMap API instead of the legacy
database and tile server, and reshape the answer into the legacy GeoJSON.

The default is the **old** path. Deploying this code changes nothing until
`PUBLIC_API_BACKEND=new` is set.

## Switch and settings

All settings are environment variables (or files the bundle carries). None
is in the repo, and none is ever logged.

| Variable | Needed | Meaning |
|---|---|---|
| `PUBLIC_API_BACKEND` | no | `old` (default) or `new`. Anything else stops the Lambda from starting. |
| `NEW_API_BASE_URL` | new | The new API's origin, e.g. the UAT API. Must be `https` (`NEW_API_ALLOW_HTTP=true` allows `http`, for the local fake only). |
| `NEW_API_ORG_ID` | new | The local organization id that owns the layers. |
| `NEW_API_KEY` | new | The organization's API key (`mamk_…`), sent as `Authorization: Bearer`. |
| `NEW_API_VERCEL_BYPASS_SECRET` or `NEW_API_VERCEL_BYPASS_SECRET_FILE` | no | **UAT testing only; must stay unset in production.** Vercel's Protection Bypass for Automation secret, sent as `x-vercel-protection-bypass` on every new-API request so UAT's Deployment Protection lets them through. Unset, the header is not sent. The inline value wins; a file path is relative to the bundle root. |
| `NEW_API_LAYER_MAP` or `NEW_API_LAYER_MAP_FILE` | new | Old layer id → new layer id, optionally with the old reply's property keys in order (below). A file path is relative to the bundle root. |
| `NEW_API_FEATURE_ID_MAP` or `NEW_API_FEATURE_ID_MAP_FILE` | no | Old-to-new feature id list from the move (below). |
| `NEW_API_PAGE_SIZE` | no | Search page size, 1-1000 (default 1000). |
| `NEW_API_TIMEOUT_MS` | no | Per-request timeout (default 20000). The Lambda's own timeout must be larger. |
| `NEW_API_COORD_DECIMALS` | no | Coordinate decimals (default 9, as the legacy tile server sent). |
| `NEW_API_STRINGIFY_VALUES` | no | Turn typed values back into text (default true; the legacy reply's values were all text). |

Layer map (Lambda environment variables are capped at 4 KB in total, so the
key lists belong in the file):

```json
{
  "101": 9001,
  "102": { "layerId": 9002, "keys": ["id", "lot", "block", "status"] }
}
```

`compare/make-fake-data.js --keys-only` writes this file, key lists
included, from saved old replies and a plain old → new id map.

Feature id map (keyed by OLD layer id, then new `feature_id` → old `mamid`):

```json
{ "101": { "1000000000001": 31, "1000000000002": 32 } }
```

## What the new path does

1. Checks the caller's key exactly as before (`tools/config.js`).
2. Looks the old layer id up in the layer map. An unmapped layer is
   "Layer not found." and no API call is made, so a key can reach only the
   mapped layers.
3. Reads the whole layer with the walk agreed for this Lambda (MAM-2084
   design rev 3.2): `POST /api/orgs/{org}/layers/{layer}/features/search`
   with `sort: feature_id asc`, `limit: 1000`, and from the second page a
   `feature_id greaterThan <last id>` filter, stopping at a short page. One
   retry on `503 search_busy`.
4. Reshapes the rows (`reshape.js`):
   - `{ success, message, data: { type: "FeatureCollection", features } }`,
     unchanged wrapper and messages;
   - each feature is `{ type, geometry, properties }`, with no feature-level `id`;
   - the search's `mam_*` intrinsics are removed;
   - every feature carries every key (the layer map's key list, then any
     other key seen), blanks as `null`;
   - values are text again (`123456` → `"123456"`);
   - `mamid` is last: the old `mamid` from the id map, else a `mamid`
     attribute if the move kept one, else the new `feature_id` (stable int64);
   - coordinates are rounded to 9 decimals.
5. `featureID` requests take the `mamid` the listing returned. An id in the
   id map is translated and read with a `feature_id equals` filter. Any other
   id is tried as a `feature_id`, then looked for in the whole layer, because
   a `mamid` attribute can only be matched by reading it.
6. `GET /layer/mvt/get/...` answers "Vector tiles are not available." on the
   new path (no calls in the last 90 days).

The new path loads none of the legacy database, S3, Cognito or Stripe
modules. Errors reach the caller as fixed messages; the log gets the HTTP
status and error code only, never a key, URL or reply body. Redirects are
not followed, so the key and the Vercel secret never reach another host.

## Tests

```bash
cd PUBLIC && node --test test/*.test.js     # Node 22 (.nvmrc is for the old code); no installs needed
```

## Comparing old and new

See `compare/README.md`.
