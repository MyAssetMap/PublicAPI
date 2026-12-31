# New-system path for `POST /layer/geojson/get`

The public API keeps its URL, its key check and its reply's layout (the known
differences are below). Behind a switch, it can read layers from the new
MyAssetMap API instead of the legacy database and tile server, and reshape the
answer into the legacy GeoJSON.

The default is the **old** path: layers come from the old system until
`PUBLIC_API_BACKEND=new` is set.

## Switch and settings

All settings are environment variables (or files the bundle carries). None
is in the repo, and keys and secrets are never logged.

| Variable | Needed | Meaning |
|---|---|---|
| `PUBLIC_API_BACKEND` | no | `old` (default) or `new`. Anything else stops the Lambda from starting. |
| `NEW_API_BASE_URL` | new | The new API's origin, e.g. the UAT API. Must be `https` (`NEW_API_ALLOW_HTTP=true` allows `http`, for the local fake only). |
| `NEW_API_ORG_ID` | new | The local organization id that owns the layers. |
| `NEW_API_KEY` | new | The organization's API key (`mamk_…`), sent as `Authorization: Bearer`. |
| `NEW_API_VERCEL_BYPASS_SECRET` or `NEW_API_VERCEL_BYPASS_SECRET_FILE` | no | **UAT testing only; must stay unset in production.** Vercel's Protection Bypass for Automation secret, sent as `x-vercel-protection-bypass` on every new-API request so UAT's Deployment Protection lets them through. Unset, the header is not sent. The inline value wins; a file path is relative to the bundle root. |
| `NEW_API_LAYER_MAP` or `NEW_API_LAYER_MAP_FILE` | new | Old layer id → new layer id, optionally with the old reply's property keys in order, field formats and renames (below). A file path is relative to the bundle root. |
| `NEW_API_FEATURE_ID_MAP` or `NEW_API_FEATURE_ID_MAP_FILE` | no | Old-to-new feature id list from the move (below). |
| `NEW_API_PAGE_SIZE` | no | Search page size, 1-1000 (default 1000). |
| `NEW_API_TIMEOUT_MS` | no | Ends one request that receives nothing for this long (default 20000). It does not limit a whole layer read (`deploy/README.md`). The Lambda's own timeout must be larger. |
| `NEW_API_COORD_DECIMALS` | no | Coordinate decimals (default 9, as the legacy tile server sent). |
| `NEW_API_STRINGIFY_VALUES` | no | Turn typed values back into text (default true; most legacy columns were text). A field with a format in the layer map follows that format either way. |

Layer map (Lambda environment variables are capped at 4 KB in total, so the
key lists belong in the file):

```json
{
  "101": 9001,
  "102": {
    "layerId": 9002,
    "keys": ["id", "lot", "price", "frontage", "foo_"],
    "formats": { "id": "number", "price": "currency", "frontage": "number" },
    "rename": { "foo_": "foo" }
  }
}
```

An entry is a new layer id, or an object with `layerId` and any of:

- `keys`: the old reply's fields, in order.
- `formats`: fields whose old value was not the plain text of the new one. Set
  per layer, because one field name can be text in one layer and a number in
  another. `null` stays `null`, and a value that does not fit the format is
  handled as if there were none.
  - `currency`: a number becomes `$1,234.00` (negative: `-$1,234.00`). Text such
    as `TBD` is unchanged. A number with more than two decimals is not rounded;
    it stays plain (`1.005`).
  - `number`: stays a JSON number, for old integer, bigint and double columns.
    Plain number text (`"60"`) becomes one too, unless JavaScript can't hold the
    number.
- `rename`: old field name → new attribute name, for names the move changed
  (`foo_` → `foo`, `foo__2` → `foo_2`). The value is output under the old name, in
  the old place, and not under the new one.

`formats` and `rename` are keyed by the **old** name, which must be in `keys`
when `keys` is given. The new name of a rename can't also be an old field of the
layer, unless that field is renamed too. If the API returns values under both
the old and the new name, they are two separate fields: that rename is not
applied, both are output, and the log counts it.

A layer the caller still asks for but that was not moved is marked retired:

```json
{ "103": { "retired": true } }
```

It answers `success: true` with an empty `features` list and makes no API
call. Mark a layer only when it is known to be retired. A layer missing from
the map is still "Layer not found.", and a mapped layer the API refuses, cannot
find or answers late is still an error, so a failure never looks like an empty
layer.

An invalid entry stops the new path with "The layer service is not configured.";
the log says what is wrong, with the layer and field where there is one.

`compare/make-layer-map.js` generates this file from saved replies (see
`compare/README.md`). It holds a customer's field names, so never commit it.

Feature id map (keyed by OLD layer id, then new `feature_id` → old `mamid`):

```json
{ "101": { "1000000000001": 31, "1000000000002": 32 } }
```

Each `mamid` must be a whole number below 1,000,000,000. Old ones are serials
that start at 1 in each layer; the numbers above are kept for new features.

The map is required before switching a caller that has stored old `mamid`s. It
must cover every moved feature of each mapped layer: one that is not in it is
taken for a new feature and gets a new number. That is not an error; the log
only counts it. The comparison's `checks` fail when an old `mamid` is absent
from the new reply, but they can't tell that an entry points at the wrong
feature. So generate the map from the move's own record of new feature to old number, never by hand
or by matching attributes, and compare each layer's entry count with its moved
feature count.

## What the new path does

1. Checks the caller's key against `tools/config.js`.
2. Looks the old layer id up in the layer map. An unmapped layer is
   "Layer not found." and no API call is made, so a key can reach only the
   mapped layers.
3. Reads the whole layer with the walk agreed for this Lambda (MAM-2084
   design rev 3.2): `POST /api/orgs/{org}/layers/{layer}/features/search`
   with `sort: feature_id asc`, `limit` set to `NEW_API_PAGE_SIZE` (1000 by
   default), and from the second page a `feature_id greaterThan <last id>`
   filter, stopping at a short page. Each request is retried once on a 503.
4. Reshapes the rows (`reshape.js`):
   - `{ success, message, data: { type: "FeatureCollection", features } }`,
     unchanged wrapper and success message;
   - each feature is `{ type, geometry, properties }`, with no feature-level `id`;
   - the search's `mam_*` intrinsics are removed;
   - every feature carries every key (the layer map's key list, then any
     other key seen), blanks as `null`;
   - fields in the layer map's `rename` go back to their old names;
   - values are text again (`123456` → `"123456"`) unless
     `NEW_API_STRINGIFY_VALUES` is false; the layer map's `currency` and
     `number` fields follow their format;
   - `mamid` is last: the old `mamid` from the id map, else
     `1000000000 + (feature_id - 1000000000000)`. The new API issues feature
     ids from 1000000000000 up and never reuses or changes one, so that number
     is stable, unique, above every old `mamid` and fits a signed 32-bit
     column. It runs out after 1,147,483,648 feature ids across the whole new
     system; from there the layer is an error, never a cut-off number. A `mamid`
     attribute on the feature is never used or output: it can repeat within a
     layer, while the id map gives each feature its own number;
   - coordinates are rounded to `NEW_API_COORD_DECIMALS` (9 by default).
5. `featureID` requests take a `mamid` the listing returned. The layer is read
   as above and that one feature is returned from it, so it has the same keys
   and values as in the listing.
6. `GET /layer/mvt/get/...` answers "Vector tiles are not available." on the
   new path (no calls in the last 90 days).

The new path loads none of the legacy database, S3, Cognito or Stripe
modules. Errors reach the caller as fixed messages. When the new API fails,
the log gets the HTTP status and error code only, never a key, URL or reply
body. Redirects are not followed, so the key and the Vercel secret never reach another host.

## Known differences from the old reply

These are accepted:

- **Whole-dollar prices.** In a `currency` field, old text `$1,234` comes back as
  `$1,234.00`: the new API has the number 1234 for both. So does a plain `1234`.
- **Polygons.** An old `Polygon` feature comes back as a `MultiPolygon` with one
  part. The old replies already mixed both types.
- **Empty text.** An old empty string comes back as `null`.
- **Feature order** is by `feature_id`; it was table order.
- **`mamid`** is a new number for a feature the id map does not have.

The layer's own `id` attribute is ordinary data: it is passed through and never
made up. A feature drawn in the new system has none until someone fills it in.

## Tests

```bash
cd PUBLIC && node --test test/*.test.js     # Node 22 (.nvmrc is for the old code); no installs needed
```

## Comparing old and new

See `compare/README.md`.
