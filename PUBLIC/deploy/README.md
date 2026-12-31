# Building and testing on UAT

Sections 1 and 2 don't change the live public API function; section 3 does.
Every AWS-changing command of `temp-lambda.sh` needs `--yes`, and the owner
approves before anything is created.

## 1. Build a bundle

The deployed bundle is the only complete copy of the API, so builds start
from it (read-only download, see `build-bundle.sh`).

```bash
# Temporary UAT test function: new backend only, no legacy credentials,
# one fresh test key saved to <zip>.test-key (never printed).
deploy/build-bundle.sh --mode temp --from deployed.zip --out temp.zip \
  --layer-map layer-map.json [--id-map feature-id-map.json]

# Live function, when it is time to switch (old path kept):
deploy/build-bundle.sh --mode live --from deployed.zip --out live.zip \
  --layer-map layer-map.json [--id-map feature-id-map.json] --add-aws-sdk
```

## 2. Temporary test function

```bash
cp deploy/temp-lambda.env.example deploy/temp-lambda.env   # untracked; fill in
deploy/temp-lambda.sh plan                  # what would be created; no AWS calls
deploy/temp-lambda.sh create --yes          # after the owner approves
deploy/temp-lambda.sh invoke <old layer id>          # one call, prints a one-line summary
node compare/run.js --config compare/compare.local.json   # all layers
deploy/temp-lambda.sh teardown --yes
```

UAT sits behind Vercel's Deployment Protection, which refuses the Lambda's
calls before they reach the API. To let them through, save the project's
Protection Bypass for Automation secret in a mode-600 file outside the repo
and name that file in `NEW_API_VERCEL_BYPASS_SECRET_FILE`. The script passes
its value as `NEW_API_VERCEL_BYPASS_SECRET`, the same way as the API key.
**This is for UAT testing only and must stay unset in production.**

`create` makes the following (names for the default `FUNCTION_NAME`):

| Resource | Name | Notes |
|---|---|---|
| IAM role | `myassetmap-api-public-uat-test-role` | Trust `lambda.amazonaws.com`; AWS managed `AWSLambdaBasicExecutionRole` (logs only). Skipped if `ROLE_ARN` names an existing role. |
| Log group | `/aws/lambda/myassetmap-api-public-uat-test` | 7-day retention |
| Lambda function | `myassetmap-api-public-uat-test` | `nodejs22.x`, 512 MB, 30 s, `PUBLIC_API_BACKEND=new`, pointing at `NEW_API_BASE_URL` (set it to UAT). No function URL, API Gateway, VPC, layers or triggers; reached only by `aws lambda invoke`. |

What it makes is tagged `temporary=true` and `delete-after=<date>`. `teardown`
deletes the function, the log group, then the role unless `ROLE_ARN` is set.

The caller needs: `sts:GetCallerIdentity`; `iam:CreateRole`,
`iam:AttachRolePolicy`, `iam:TagRole`, `iam:PassRole`, `iam:DetachRolePolicy`,
`iam:DeleteRole` (role steps; only `iam:PassRole` with `ROLE_ARN`);
`logs:CreateLogGroup`, `logs:PutRetentionPolicy`, `logs:TagResource`,
`logs:DeleteLogGroup`; `lambda:CreateFunction`, `lambda:GetFunction`,
`lambda:TagResource`, `lambda:UpdateFunctionCode`,
`lambda:UpdateFunctionConfiguration`, `lambda:InvokeFunction`,
`lambda:DeleteFunction`.

## 3. Switching the live function (later, the owner's call)

- The live function runs Node 14, which AWS has deprecated; a new build
  should move it to `nodejs22.x`. The old path's legacy modules need
  `aws-sdk` v2 bundled on any newer runtime (`--add-aws-sdk`).
- Pass `--id-map` if the caller has stored old `mamid`s. Generate the map from
  the move's own record of new feature to old number, never by hand or by
  matching attributes, and check that each mapped layer has as many entries as
  it has moved features. Then run the comparison with `checks`, on old and new
  replies from the same data. "Old `mamid` not in the new reply" fails when an
  old number is absent from the new reply. It can't tell that an entry points at
  the wrong feature.
- Raise the function's timeout from 6 to 30 seconds. It is set on the function
  in AWS, not in this repo (`serverless.yml` names no timeout, and its runtime
  is not the live one). Why 30: API Gateway stops waiting at 29 s by default,
  and at that limit more would not help. The temporary function read every layer
  at 30 s. Check that the gateway's own integration timeout is not set below
  29 s.
- No `NEW_API_*` setting limits a whole layer read. `NEW_API_TIMEOUT_MS` (20 s
  by default) ends one request that receives nothing for that long, and the
  caller then gets this function's error reply if the gateway is still waiting.
  At the default page size (1,000), a layer of fewer than 1,000 features is one
  request if nothing is retried; a layer of exactly 1,000 takes a second one, and
  a smaller `NEW_API_PAGE_SIZE` can mean more requests. Several pages, a retry after
  a 503 or a reply that trickles in can pass the gateway's limit, and then the
  caller gets the gateway's error instead. Either way it is an error, never an
  empty layer.
- Set the `NEW_API_*` variables, then `PUBLIC_API_BACKEND=new`. Rolling back
  is setting it to `old`.
- Leave `NEW_API_VERCEL_BYPASS_SECRET` and `NEW_API_VERCEL_BYPASS_SECRET_FILE`
  unset. They are for UAT testing only.
