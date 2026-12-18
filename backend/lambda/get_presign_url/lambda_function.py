import base64
import binascii
import json
import logging
import os
import time
import uuid
from datetime import datetime, timedelta, timezone

import boto3
from botocore.config import Config
from botocore.exceptions import ClientError

# Configure logger — Lambda automatically routes this to CloudWatch Logs
logger = logging.getLogger()
logger.setLevel(logging.INFO)

_region = os.environ.get("AWS_REGION", "ap-southeast-2")
_s3 = boto3.client(
    "s3",
    region_name=_region,
    config=Config(signature_version="s3v4", s3={"addressing_style": "virtual"}),
)
_ddb = boto3.client("dynamodb", region_name=_region)

_cognito = boto3.client("cognito-idp", region_name=_region)

BUCKET = os.environ["BUCKET_NAME"]
TABLE = os.environ["TABLE_NAME"]

# ── Sign-in ──────────────────────────────────────────────────────────────────
# Every presign leads to one Bedrock call, so this is where a caller is made to
# prove who they are and where their daily allowance is spent. /result is left
# open on purpose: it costs nothing and is keyed by an unguessable job id.
#
# The token travels in X-SecureBin-Auth, not Authorization. CloudFront's origin
# access control signs each request to the Function URL with SigV4 and that
# signature occupies the Authorization header, so a viewer's Authorization
# header can never reach this function. The distribution's /presign behaviour
# must forward X-SecureBin-Auth (an origin request policy that forwards all
# viewer headers does), or every signed-in request arrives without it.
AUTH_HEADER = "x-securebin-auth"
USER_POOL_ID = os.environ.get("USER_POOL_ID", "")
USER_POOL_CLIENT_ID = os.environ.get("USER_POOL_CLIENT_ID", "")
EXPECTED_ISSUER = (
    f"https://cognito-idp.{_region}.amazonaws.com/{USER_POOL_ID}" if USER_POOL_ID else ""
)
# "false" while installed copies of the app that predate sign-in are still in
# use: a request with no token is let through, but a token that is present is
# always checked and always counted. Flip to "true" once those copies are gone.
REQUIRE_AUTH = os.environ.get("REQUIRE_AUTH", "false").lower() == "true"
QUOTA_TABLE = os.environ.get("QUOTA_TABLE", "")
DAILY_SCAN_LIMIT = int(os.environ.get("DAILY_SCAN_LIMIT", "30"))
QUOTA_TTL_DAYS = 2
# Allowances reset at midnight in eastern Australia. A fixed offset rather than
# a zone name: it needs no tz database in the runtime, and a daylight-saving
# hour either way does not matter for a daily cap.
_QUOTA_TZ = timezone(timedelta(hours=10))
EXPIRES = 300
TTL_HOURS = 24
ALLOWED_MEDIA = {"image/jpeg", "image/png", "image/webp"}

# state/council are attacker-controlled and end up interpolated into the Bedrock
# prompt. Character filtering is not sufficient — a payload can be spelled with
# ordinary letters — so validate against the exact council allowlist generated
# from constants/councils.ts.
try:
    from councils import COUNCILS
except ImportError:  # pragma: no cover - packaging safety net
    COUNCILS = {}
    logger.error("councils allowlist missing from deployment package")

ALLOWED_STATES = set(COUNCILS) or {
    "ACT", "NSW", "NT", "QLD", "SA", "TAS", "VIC", "WA",
}


def _json(status, obj):
    """Shape a value as an API Gateway proxy response.

    Restored after 17023ef removed it while adding the council allowlist: every
    return path in this module calls it, including the error path, so the
    function raised NameError on success AND again inside its own except block,
    surfacing as a 502 on every request. The deployed Lambda still carried this
    definition, which is why production kept working while the repo did not.
    """
    return {
        "statusCode": status,
        "headers": {"Content-Type": "application/json"},
        "body": json.dumps(obj),
    }


class AuthError(Exception):
    """The caller's token is missing, malformed, foreign, expired or revoked."""


def _token_from(event):
    headers = event.get("headers") or {}
    # Function URLs lowercase header names; be tolerant of a test harness or a
    # future API Gateway front that does not.
    raw = headers.get(AUTH_HEADER)
    if raw is None:
        for name, value in headers.items():
            if name.lower() == AUTH_HEADER:
                raw = value
                break
    raw = (raw or "").strip()
    if raw[:7].lower() == "bearer ":
        raw = raw[7:].strip()
    return raw


def _unverified_claims(token):
    """Decode a JWT payload without checking its signature.

    Never trusted on its own: Cognito's GetUser verifies the signature, expiry
    and revocation. What GetUser does NOT do is check that the token came from
    THIS user pool — any Cognito pool's access token passes GetUser against the
    pool that issued it, and anyone can create a pool. The issuer and client
    checks below are what tie the token to SecureBin.
    """
    parts = token.split(".")
    if len(parts) != 3:
        raise AuthError("not a JWT")
    payload = parts[1] + "=" * (-len(parts[1]) % 4)
    try:
        claims = json.loads(base64.urlsafe_b64decode(payload))
    except (binascii.Error, ValueError, UnicodeDecodeError):
        raise AuthError("undecodable payload")
    if not isinstance(claims, dict):
        raise AuthError("payload is not an object")
    return claims


def _authenticate(token, now):
    """Return the Cognito user id (sub) for a valid SecureBin access token."""
    if not EXPECTED_ISSUER or not USER_POOL_CLIENT_ID:
        # Misconfiguration must not read as "nobody is signed in", which in
        # soft mode would wave every request through uncounted.
        raise RuntimeError("USER_POOL_ID / USER_POOL_CLIENT_ID not configured")
    claims = _unverified_claims(token)
    if claims.get("iss") != EXPECTED_ISSUER:
        raise AuthError("wrong issuer")
    if claims.get("client_id") != USER_POOL_CLIENT_ID:
        raise AuthError("wrong client")
    if claims.get("token_use") != "access":
        raise AuthError("not an access token")
    exp = claims.get("exp")
    if not isinstance(exp, (int, float)) or exp <= now:
        raise AuthError("expired")
    sub = claims.get("sub")
    if not isinstance(sub, str) or not sub:
        raise AuthError("no subject")
    try:
        user = _cognito.get_user(AccessToken=token)
    except ClientError as e:
        code = e.response.get("Error", {}).get("Code", "")
        if code in ("NotAuthorizedException", "UserNotFoundException"):
            raise AuthError(code)
        raise
    attrs = {a.get("Name"): a.get("Value") for a in user.get("UserAttributes", [])}
    if attrs.get("sub") and attrs["sub"] != sub:
        raise AuthError("subject mismatch")
    return sub


class QuotaExceeded(Exception):
    pass


def _quota_day(now):
    return datetime.fromtimestamp(now, _QUOTA_TZ).strftime("%Y-%m-%d")


def _consume_quota(user_id, now):
    """Count one scan against today's allowance, refusing past the limit.

    One conditional write: the check and the increment cannot be split by a
    concurrent request, so parallel scans cannot overshoot the limit.
    """
    try:
        resp = _ddb.update_item(
            TableName=QUOTA_TABLE,
            Key={"userDay": {"S": f"{user_id}#{_quota_day(now)}"}},
            UpdateExpression="ADD scans :one SET #ttl = if_not_exists(#ttl, :ttl)",
            ConditionExpression="attribute_not_exists(scans) OR scans < :limit",
            ExpressionAttributeNames={"#ttl": "ttl"},
            ExpressionAttributeValues={
                ":one": {"N": "1"},
                ":limit": {"N": str(DAILY_SCAN_LIMIT)},
                ":ttl": {"N": str(int(now) + QUOTA_TTL_DAYS * 86400)},
            },
            ReturnValues="UPDATED_NEW",
        )
    except ClientError as e:
        if e.response.get("Error", {}).get("Code") == "ConditionalCheckFailedException":
            raise QuotaExceeded()
        raise
    return int(resp["Attributes"]["scans"]["N"])


def _validate_location(state, council):
    """Return (state, council) only if they are an exact known pair.

    Anything else degrades to ("", ""), which the categorizer treats as
    'location unknown' — never as free text to embed in the prompt.
    """
    state = (state or "").strip().upper()
    council = " ".join((council or "").split())
    if state not in ALLOWED_STATES:
        return "", ""
    if council not in COUNCILS.get(state, ()):
        return "", ""
    return state, council


def _location_report(raw_state, raw_council, state, council):
    """Describe the outcome of location validation for the API response.

    "accepted" means a known state/council pair will shape the advice,
    "rejected" means one was supplied but is not in the allowlist, and "none"
    means the caller sent no location. Rejected input is not echoed back: it is
    untrusted text and the caller already has it.
    """
    if state and council:
        return {"status": "accepted", "state": state, "council": council}
    if raw_state or raw_council:
        return {"status": "rejected", "state": None, "council": None}
    return {"status": "none", "state": None, "council": None}


def lambda_handler(event, context):
    request_id = getattr(context, "aws_request_id", "unknown")
    logger.info("presign invoked", extra={"request_id": request_id})

    try:
        # Step 0: who is asking, and do they have scans left today?
        now = int(time.time())
        token = _token_from(event)
        user_id = None
        if token:
            try:
                user_id = _authenticate(token, now)
            except AuthError as e:
                logger.info("Rejected token (%s) | request_id=%s", e, request_id)
                return _json(401, {"error": "Sign in again", "code": "AUTH_INVALID"})
        elif REQUIRE_AUTH:
            logger.info("No token | request_id=%s", request_id)
            return _json(401, {"error": "Sign in required", "code": "AUTH_REQUIRED"})
        else:
            logger.info("No token, allowed while REQUIRE_AUTH=false | request_id=%s", request_id)

        if user_id:
            try:
                used = _consume_quota(user_id, now)
            except QuotaExceeded:
                logger.info("Daily limit reached | user=%s | request_id=%s", user_id, request_id)
                return _json(429, {
                    "error": "Daily scan limit reached",
                    "code": "QUOTA_EXCEEDED",
                    "limit": DAILY_SCAN_LIMIT,
                })
            logger.info("Scan %d/%d today | user=%s | request_id=%s",
                        used, DAILY_SCAN_LIMIT, user_id, request_id)

        # Step 1: parse mediaType from query string
        params = event.get("queryStringParameters") or {}                     
        media_type = params.get("mediaType")
        raw_state = params.get("state") or ""
        raw_council = params.get("council") or ""
        state, council = _validate_location(raw_state, raw_council)
        if (raw_state or raw_council) and not (state and council):
            logger.warning(
                "Rejected location input | request_id=%s | raw_state=%r | raw_council=%r",
                request_id, raw_state[:120], raw_council[:120],
            )
        logger.info("Parsed request | request_id=%s | mediaType=%s | council=%s | state=%s", request_id, media_type, council, state)  

        # Step 2: validate mediaType
        if media_type not in ALLOWED_MEDIA:
            logger.warning(
                "Rejected mediaType=%r (allowed=%s) | request_id=%s",
                media_type, sorted(ALLOWED_MEDIA), request_id,
            )
            return _json(400, {"error": "Invalid or missing mediaType"})

        # Step 3: generate jobId and S3 key
        job_id = str(uuid.uuid4())
        ext = media_type.split("/")[1]
        key = f"uploads/{job_id}.{ext}"
        logger.info("Generated job | jobId=%s | key=%s | request_id=%s", job_id, key, request_id)

        # Step 4: write pending row to DynamoDB
        ttl_value = now + TTL_HOURS * 3600
        try:
            _ddb.put_item(
                TableName=TABLE,
                Item={
                    "jobId": {"S": job_id},
                    "status": {"S": "pending"},
                    "key": {"S": key},
                    "council": {"S": council},
                    "state": {"S": state},
                    "createdAt": {"N": str(now)},
                    "ttl": {"N": str(ttl_value)},
                },
            )
            logger.info(
                "DynamoDB put_item OK | jobId=%s | table=%s | ttl=%d | request_id=%s | mediaType=%s | council=%s | state=%s",
                job_id, TABLE, ttl_value, request_id, media_type, council, state
            )
        except Exception:
            logger.exception(
                "DynamoDB put_item failed | jobId=%s | table=%s | request_id=%s",
                job_id, TABLE, request_id,
            )
            raise

        # Step 5: generate presigned POST
        try:
            MAX_BYTES = 5 * 1024 * 1024
            post_data = _s3.generate_presigned_post(
                Bucket=BUCKET,
                Key=key,
                Fields={"Content-Type": media_type},
                Conditions=[
                    {"Content-Type": media_type},
                    ["content-length-range", 1, MAX_BYTES]
                ],
                ExpiresIn=EXPIRES
            )
            logger.info(
                "Presigned POST generated | jobId=%s | bucket=%s | expires_in=%d | request_id=%s",
                job_id, BUCKET, EXPIRES, request_id,
            )
        except Exception:
            logger.exception(
                "Presign failed | jobId=%s | bucket=%s | request_id=%s",
                job_id, BUCKET, request_id,
            )
            raise

        # Step 6: return success. An unrecognised council does not fail the
        # request — the scan still runs with general guidance — but it must not be
        # silent either, or the caller gets a valid bin and never learns its
        # location was ignored.
        logger.info("presign success | jobId=%s | request_id=%s", job_id, request_id)
        return _json(200, {
            "uploadUrl": post_data["url"],
            "uploadFields": post_data["fields"],
            "jobId": job_id,
            "expiresIn": EXPIRES,
            "location": _location_report(raw_state, raw_council, state, council),
        })

    except Exception:
        logger.exception("presign failed with unexpected error | request_id=%s", request_id)
        return _json(500, {"error": "Internal error"})