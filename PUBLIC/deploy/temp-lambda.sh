#!/usr/bin/env bash
# A TEMPORARY, separate Lambda for testing the new-system path against UAT.
# It never touches the live public API function, its API Gateway or its role.
#
#   deploy/temp-lambda.sh plan                 # print what would be created (default; no AWS calls)
#   deploy/temp-lambda.sh create --yes         # create role, log group and function
#   deploy/temp-lambda.sh update-code --yes    # upload a rebuilt zip
#   deploy/temp-lambda.sh update-env --yes     # re-apply the environment (e.g. a new key or map)
#   deploy/temp-lambda.sh invoke <old layer id> [map id]   # one test call; prints a summary only
#   deploy/temp-lambda.sh teardown --yes       # delete everything create made
#
# Settings come from an untracked file (default deploy/temp-lambda.env, see
# deploy/temp-lambda.env.example). Secrets are read from files named there
# and passed to AWS through a mode-600 temp file that is deleted when the
# script exits, whether or not it succeeded. Nothing secret is printed or put
# on a command line.
#
# What `create` makes (all names fixed below, all tagged temporary):
#   1. IAM role  <FUNCTION_NAME>-role  (trust: lambda.amazonaws.com), with the
#      AWS managed policy AWSLambdaBasicExecutionRole attached (CloudWatch Logs
#      only). Skipped when ROLE_ARN is set (an existing role is passed instead).
#   2. CloudWatch log group /aws/lambda/<FUNCTION_NAME>, 7-day retention.
#   3. Lambda function <FUNCTION_NAME>: nodejs22.x, x86_64, 512 MB, 30 s,
#      handler index.handler, environment pointing at UAT
#      (PUBLIC_API_BACKEND=new). No function URL, no API Gateway, no VPC,
#      no layers, no triggers: it is reached only by `aws lambda invoke`.
set -euo pipefail

cmd="${1:-plan}"; shift || true
yes=0
args=()
for a in "$@"; do
	if [ "$a" = "--yes" ]; then yes=1; else args+=("$a"); fi
done

here="$(cd "$(dirname "$0")" && pwd)"
env_file="${TEMP_LAMBDA_ENV:-$here/temp-lambda.env}"
if [ ! -f "$env_file" ]; then
	echo "Settings file not found: $env_file (copy temp-lambda.env.example)" >&2
	exit 2
fi
# shellcheck disable=SC1090
set -a; . "$env_file"; set +a

FUNCTION_NAME="${FUNCTION_NAME:-myassetmap-api-public-uat-test}"
ROLE_NAME="${FUNCTION_NAME}-role"
LOG_GROUP="/aws/lambda/${FUNCTION_NAME}"
RUNTIME="nodejs22.x"
DELETE_AFTER="${DELETE_AFTER:-$(date -u -v+14d +%Y-%m-%d 2>/dev/null || date -u -d '+14 days' +%Y-%m-%d)}"
TAGS="temporary=true,purpose=public-api-new-system-uat-test,delete-after=${DELETE_AFTER}"
POLICY_ARN="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"

case "$FUNCTION_NAME" in
	*uat-test*) ;;
	*) echo "FUNCTION_NAME must contain 'uat-test' so it can never name the live function." >&2; exit 2 ;;
esac

# Every temp file holding a secret goes in here (mode 700).
secret_dir="$(mktemp -d)"
trap 'rm -r "$secret_dir"' EXIT

aws_() { aws --profile "${AWS_PROFILE:?}" --region "${AWS_REGION:?}" "$@"; }

need_yes() {
	if [ "$yes" != 1 ]; then
		echo "Refusing to change AWS without --yes. Run '$0 plan' to see what this does." >&2
		exit 2
	fi
}

check_account() {
	local acct
	acct="$(aws_ sts get-caller-identity --query Account --output text)"
	if [ "$acct" != "${EXPECTED_ACCOUNT_ID:?}" ]; then
		echo "The profile is for a different AWS account than EXPECTED_ACCOUNT_ID. Stopping." >&2
		exit 1
	fi
}

# Writes the function's environment as JSON to a mode-600 file and prints its path.
write_env_json() {
	local f
	f="$secret_dir/env.json"
	(umask 077; : > "$f")
	local bypass=""
	if [ -n "${NEW_API_VERCEL_BYPASS_SECRET_FILE:-}" ]; then
		bypass="$(cat "$NEW_API_VERCEL_BYPASS_SECRET_FILE")" || return 1
	fi
	NEW_API_KEY_VALUE="$(cat "${NEW_API_KEY_FILE:?}")" VERCEL_BYPASS_VALUE="$bypass" node -e '
		const env = {
			PUBLIC_API_BACKEND: "new",
			NEW_API_BASE_URL: process.env.NEW_API_BASE_URL,
			NEW_API_ORG_ID: process.env.NEW_API_ORG_ID,
			NEW_API_KEY: process.env.NEW_API_KEY_VALUE,
			NEW_API_LAYER_MAP_FILE: "newSystem-data/layer-map.json",
		};
		if (process.env.WITH_ID_MAP === "true") {
			env.NEW_API_FEATURE_ID_MAP_FILE = "newSystem-data/feature-id-map.json";
		}
		// UAT testing only: lets the calls through Vercel Deployment Protection.
		if (process.env.NEW_API_VERCEL_BYPASS_SECRET_FILE) {
			env.NEW_API_VERCEL_BYPASS_SECRET = process.env.VERCEL_BYPASS_VALUE.trim();
		}
		for (const [k, v] of Object.entries(env)) {
			if (!v) { console.error(k + " is empty"); process.exit(1); }
		}
		require("fs").writeFileSync(process.argv[1], JSON.stringify({ Variables: env }));
	' "$f" || return 1
	echo "$f"
}

plan() {
	cat <<EOF
Temporary UAT test Lambda: nothing below exists until '$0 create --yes'.

Account / region : EXPECTED_ACCOUNT_ID from $env_file / ${AWS_REGION:-<AWS_REGION>}
Profile          : ${AWS_PROFILE:-<AWS_PROFILE>}

Creates:
  1. IAM role       ${ROLE_ARN:-$ROLE_NAME (new; trust lambda.amazonaws.com; attaches AWSLambdaBasicExecutionRole)}
  2. Log group      $LOG_GROUP (retention 7 days)
  3. Lambda         $FUNCTION_NAME ($RUNTIME, x86_64, 512 MB, 30 s, index.handler)
                    code: ${BUNDLE_ZIP:-<BUNDLE_ZIP>} (built with deploy/build-bundle.sh --mode temp)
                    env:  PUBLIC_API_BACKEND=new, NEW_API_BASE_URL=${NEW_API_BASE_URL:-<UAT API>},
                          NEW_API_ORG_ID=<from settings>, NEW_API_KEY=<from NEW_API_KEY_FILE>,
                          NEW_API_LAYER_MAP_FILE=newSystem-data/layer-map.json
                          $( [ -n "${NEW_API_VERCEL_BYPASS_SECRET_FILE:-}" ] && echo "NEW_API_VERCEL_BYPASS_SECRET=<from NEW_API_VERCEL_BYPASS_SECRET_FILE; UAT testing only>" )
                          $( [ "${WITH_ID_MAP:-false}" = true ] && echo "NEW_API_FEATURE_ID_MAP_FILE=newSystem-data/feature-id-map.json" )
                    tags: $TAGS
  No function URL, API Gateway, VPC, layer or trigger. Reached only by 'aws lambda invoke'.

Caller permissions needed (on these resources only):
  sts:GetCallerIdentity
  iam:CreateRole, iam:AttachRolePolicy, iam:TagRole, iam:GetRole        (skip with ROLE_ARN)
  iam:PassRole (on the role)
  iam:DetachRolePolicy, iam:DeleteRole                                    (teardown)
  logs:CreateLogGroup, logs:PutRetentionPolicy, logs:TagResource, logs:DeleteLogGroup
  lambda:CreateFunction, lambda:GetFunction, lambda:TagResource,
  lambda:UpdateFunctionCode, lambda:UpdateFunctionConfiguration,
  lambda:InvokeFunction, lambda:DeleteFunction

Teardown ('$0 teardown --yes') deletes, in order: the function, the log group,
then (if this script created it) detaches the policy and deletes the role.
EOF
}

create() {
	need_yes; check_account
	[ -f "${BUNDLE_ZIP:?}" ] || { echo "BUNDLE_ZIP not found" >&2; exit 1; }
	if aws_ lambda get-function --function-name "$FUNCTION_NAME" >/dev/null 2>&1; then
		echo "$FUNCTION_NAME already exists; use update-code / update-env." >&2; exit 1
	fi

	local role_arn="${ROLE_ARN:-}"
	if [ -z "$role_arn" ]; then
		local trust; trust="$(mktemp)"
		printf '%s' '{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Service":"lambda.amazonaws.com"},"Action":"sts:AssumeRole"}]}' > "$trust"
		role_arn="$(aws_ iam create-role --role-name "$ROLE_NAME" \
			--assume-role-policy-document "file://$trust" \
			--description "TEMPORARY: public API new-system UAT test. Delete after ${DELETE_AFTER}." \
			--tags Key=temporary,Value=true Key=delete-after,Value="$DELETE_AFTER" \
			--query Role.Arn --output text)"
		rm "$trust"
		aws_ iam attach-role-policy --role-name "$ROLE_NAME" --policy-arn "$POLICY_ARN"
		echo "created role $ROLE_NAME"
	fi

	aws_ logs create-log-group --log-group-name "$LOG_GROUP" \
		--tags temporary=true,delete-after="$DELETE_AFTER" 2>/dev/null || true
	aws_ logs put-retention-policy --log-group-name "$LOG_GROUP" --retention-in-days 7
	echo "log group $LOG_GROUP (7 days)"

	local envf; envf="$(write_env_json)"
	# A new role takes a few seconds to become usable by Lambda.
	local tries=0
	until aws_ lambda create-function --function-name "$FUNCTION_NAME" \
		--runtime "$RUNTIME" --architectures x86_64 --handler index.handler \
		--memory-size 512 --timeout 30 --role "$role_arn" \
		--zip-file "fileb://$BUNDLE_ZIP" --environment "file://$envf" \
		--description "TEMPORARY UAT test of the public API new-system path. Delete after ${DELETE_AFTER}." \
		--tags "$TAGS" >/dev/null 2>"$envf.err"; do
		tries=$((tries + 1))
		if [ $tries -ge 10 ] || ! grep -q "cannot be assumed" "$envf.err"; then
			echo "create-function failed" >&2; exit 1
		fi
		sleep 6
	done
	aws_ lambda wait function-active-v2 --function-name "$FUNCTION_NAME"
	echo "created function $FUNCTION_NAME"
}

update_code() {
	need_yes; check_account
	aws_ lambda update-function-code --function-name "$FUNCTION_NAME" \
		--zip-file "fileb://${BUNDLE_ZIP:?}" >/dev/null
	aws_ lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
	echo "updated code"
}

update_env() {
	need_yes; check_account
	local envf; envf="$(write_env_json)"
	aws_ lambda update-function-configuration --function-name "$FUNCTION_NAME" \
		--environment "file://$envf" >/dev/null
	aws_ lambda wait function-updated-v2 --function-name "$FUNCTION_NAME"
	echo "updated environment"
}

invoke() {
	check_account
	local layer="${args[0]:?old layer id}" map="${args[1]:-2}"
	local dir="$secret_dir"
	TEST_KEY="$(cat "${TEST_KEY_FILE:?}")" LAYER="$layer" MAP="$map" node -e '
		const body = JSON.stringify({ mapID: Number(process.env.MAP), layerID: Number(process.env.LAYER) });
		const key = process.env.TEST_KEY;
		require("fs").writeFileSync(process.argv[1], JSON.stringify({
			resource: "/{proxy+}", path: "/layer/geojson/get", httpMethod: "POST",
			headers: { "Content-Type": "application/json", Authorization: key },
			multiValueHeaders: { "Content-Type": ["application/json"], Authorization: [key] },
			requestContext: { stage: "public", httpMethod: "POST", path: "/public/layer/geojson/get", identity: { sourceIp: "127.0.0.1" } },
			pathParameters: { proxy: "layer/geojson/get" }, body: body, isBase64Encoded: false,
		}), { mode: 0o600 });
	' "$dir/event.json"
	local fn_error
	fn_error="$(aws_ lambda invoke --function-name "$FUNCTION_NAME" \
		--cli-binary-format raw-in-base64-out --payload "fileb://$dir/event.json" \
		--query FunctionError --output text "$dir/reply.json")"
	if [ "$fn_error" != "None" ]; then
		# The call reached Lambda but the function itself failed. Show the error's
		# type only; its message and stack may hold data.
		node -e '
			let type = "unknown";
			try { type = JSON.parse(require("fs").readFileSync(process.argv[2], "utf8")).errorType || type; } catch (e) {}
			console.error("The function failed (" + process.argv[1] + "), error type: " +
				String(type).replace(/[^A-Za-z0-9_.]/g, "").slice(0, 80) + ". See its log group.");
		' "$fn_error" "$dir/reply.json"
		exit 1
	fi
	node -e '
		const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
		const b = JSON.parse(r.body || "{}");
		const f = (b.data && b.data.features) || [];
		console.log("status " + r.statusCode + ", success " + b.success + ", message: " + b.message +
			", features " + f.length + (f[0] ? ", first feature keys " + Object.keys(f[0].properties).length : ""));
	' "$dir/reply.json"
}

# remove <what> <aws arguments...>: "already gone" only when AWS says the
# resource does not exist. Any other error is shown and returned.
remove() {
	local what="$1" err="$secret_dir/remove.err"; shift
	if aws_ "$@" >/dev/null 2>"$err"; then
		echo "removed $what"
	elif grep -qE '\((ResourceNotFoundException|NoSuchEntity|NoSuchEntityException)\)' "$err"; then
		echo "$what already gone"
	else
		echo "could not remove $what:" >&2
		cat "$err" >&2
		return 1
	fi
}

teardown() {
	need_yes; check_account
	local failed=0
	remove "function" lambda delete-function --function-name "$FUNCTION_NAME" || failed=1
	remove "log group" logs delete-log-group --log-group-name "$LOG_GROUP" || failed=1
	if [ -z "${ROLE_ARN:-}" ]; then
		remove "role policy" iam detach-role-policy --role-name "$ROLE_NAME" --policy-arn "$POLICY_ARN" || failed=1
		remove "role" iam delete-role --role-name "$ROLE_NAME" || failed=1
	fi
	if [ "$failed" != 0 ]; then
		echo "Teardown is NOT complete: something above could not be removed. Fix it and run teardown again." >&2
		exit 1
	fi
	echo "Teardown done. Also delete the local test key file and bundle zip."
}

case "$cmd" in
	plan) plan ;;
	create) create ;;
	update-code) update_code ;;
	update-env) update_env ;;
	invoke) invoke ;;
	teardown) teardown ;;
	*) echo "Unknown command: $cmd" >&2; exit 2 ;;
esac
