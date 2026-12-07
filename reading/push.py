import base64
import json
import re
from datetime import date, datetime
from urllib.parse import urlsplit

import requests
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from pydantic import BaseModel, Field, field_validator
from py_vapid import Vapid
from pywebpush import WebPushException, webpush

from .articles import active_review, sha256
from .errors import StageError
from .config import Settings
from .store import connect

PUSH_HOSTS = {"fcm.googleapis.com", "updates.push.services.mozilla.com"}


def validated_endpoint(endpoint: str) -> str:
    if len(endpoint) > 2048 or not re.fullmatch(r"[!-~]+", endpoint) or "\\" in endpoint:
        raise ValueError("invalid endpoint characters")
    url = urlsplit(endpoint)
    host = url.hostname
    if (url.scheme != "https" or not host or url.netloc != host
            or not url.path.startswith("/") or url.path == "/" or "#" in endpoint
            or not (host in PUSH_HOSTS or re.fullmatch(r"(?:[a-z0-9-]+\.)+push\.apple\.com", host))):
        raise ValueError("unsupported push endpoint")
    return endpoint


def encode_key(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def decode_key(value: str, size: int) -> bytes:
    if not re.fullmatch(r"[A-Za-z0-9_-]+", value):
        raise ValueError("invalid push key")
    raw = base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))
    if len(raw) != size or encode_key(raw) != value:
        raise ValueError("invalid push key")
    return raw


class Endpoint(BaseModel):
    endpoint: str = Field(max_length=2048)

    @field_validator("endpoint")
    @classmethod
    def check_endpoint(cls, value: str) -> str:
        return validated_endpoint(value)


class Keys(BaseModel):
    p256dh: str = Field(min_length=87, max_length=87)
    auth: str = Field(min_length=22, max_length=22)

    @field_validator("p256dh")
    @classmethod
    def check_p256dh(cls, value: str) -> str:
        ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), decode_key(value, 65))
        return value

    @field_validator("auth")
    @classmethod
    def check_auth(cls, value: str) -> str:
        decode_key(value, 16)
        return value


class Subscription(Endpoint):
    keys: Keys


def key_for(settings: Settings) -> ec.EllipticCurvePrivateKey:
    if not settings.vapid_key:
        raise StageError("vapid_key_not_configured")
    try:
        key = serialization.load_pem_private_key(settings.vapid_key.read_bytes(), password=None)
    except (OSError, ValueError, TypeError):
        raise StageError("vapid_key_unavailable") from None
    if not isinstance(key, ec.EllipticCurvePrivateKey) or not isinstance(key.curve, ec.SECP256R1):
        raise StageError("vapid_requires_p256")
    return key


def public_key(settings: Settings) -> str:
    return encode_key(key_for(settings).public_key().public_bytes(
        serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint,
    ))


class PushSession(requests.Session):
    def request(self, method, url, **kwargs):
        validated_endpoint(url)
        return super().request(method, url, **(kwargs | {"allow_redirects": False}))


def open_transport(settings: Settings):
    subject = urlsplit(settings.vapid_subject)
    if (subject.scheme != "https" or not subject.hostname or "." not in subject.hostname
            or subject.hostname.endswith(".localhost") or subject.username is not None or subject.fragment):
        raise StageError("vapid_subject_requires_https_contact")
    # py-vapid's strict mode validates mailto only. The deployment uses an
    # RFC 8292 HTTPS contact URI, validated above.
    vapid = Vapid(private_key=key_for(settings), conf={"no-strict": True})

    def transport(subscription: dict, payload: dict) -> int | None:
        try:
            with PushSession() as session:
                session.trust_env = False
                response = webpush(
                    subscription_info=subscription, data=json.dumps(payload, ensure_ascii=False),
                    vapid_private_key=vapid, vapid_claims={"sub": settings.vapid_subject},
                    headers={"Topic": "douyin-" + payload["date"].replace("-", "")},
                    ttl=86400, timeout=20, requests_session=session,
                )
            return response.status_code
        except WebPushException as exc:
            return exc.response.status_code if exc.response is not None else 0
        except (requests.ConnectTimeout, ValueError):
            return 0
        except requests.RequestException:
            # A peer may have accepted the body before the connection was lost.
            return None

    return transport


def local_day(settings: Settings) -> str:
    return datetime.now(settings.timezone).date().isoformat()


def send_daily(settings: Settings, day: str, transport=None) -> dict:
    day = date.fromisoformat(day).isoformat()
    if day > local_day(settings):
        raise StageError("push_day_is_in_the_future")
    result = {"date": day, "article_ids": [], "sent": 0, "failed": 0, "removed": 0, "uncertain": 0}
    with connect(settings) as db:
        subscriptions = db.execute("SELECT * FROM subscriptions").fetchall()
        batch_exists = db.execute("SELECT 1 FROM batches WHERE day = ?", (day,)).fetchone()
        if not subscriptions:
            return result
        if batch_exists:
            rows = db.execute(
                """
                SELECT f.* FROM batch_articles b JOIN reading_favorites f ON f.id = b.article_id
                WHERE b.day = ? AND f.read_at IS NULL ORDER BY b.position
                """, (day,),
            )
        elif day == local_day(settings):
            rows = db.execute(
                """
                SELECT * FROM reading_favorites WHERE article IS NOT NULL AND read_at IS NULL
                    AND id NOT IN (SELECT article_id FROM batch_articles)
                ORDER BY generation DESC, position ASC
                """,
            )
        else:
            return result
        ids = []
        for row in rows:
            if active_review(settings, row):
                ids.append(row["id"])
                if len(ids) == 3:
                    break
        if not ids:
            return result
        eligible = []
        for row in subscriptions:
            digest = sha256(row["endpoint"].encode())
            prior = db.execute(
                "SELECT state FROM deliveries WHERE day = ? AND endpoint_digest = ?", (day, digest),
            ).fetchone()
            if prior and prior["state"] in {"sending", "uncertain"}:
                result["uncertain"] += 1
            if not prior or prior["state"] == "retry":
                eligible.append((row, digest))
        result["article_ids"] = ids
        if not eligible:
            return result
        transport = transport or open_transport(settings)
        if not batch_exists:
            db.execute("INSERT INTO batches (day) VALUES (?)", (day,))
            db.executemany(
                "INSERT INTO batch_articles (day, article_id, position) VALUES (?, ?, ?)",
                [(day, video_id, i) for i, video_id in enumerate(ids)],
            )
    payload = {
        "date": day, "title": "收藏阅读", "body": f"有 {len(ids)} 篇收藏可以阅读",
        "url": "/", "article_ids": ids,
    }
    for row, digest in eligible:
        endpoint = row["endpoint"]
        with connect(settings) as db:
            current = db.execute("SELECT * FROM subscriptions WHERE endpoint = ?", (endpoint,)).fetchone()
            if not current or current != row:
                continue
            db.execute(
                """
                INSERT INTO deliveries (day, endpoint_digest, state) VALUES (?, ?, 'sending')
                ON CONFLICT(day, endpoint_digest) DO UPDATE SET state = 'sending', error = NULL
                """, (day, digest),
            )
        try:
            subscription = Subscription(endpoint=endpoint, keys={"p256dh": row["p256dh"], "auth": row["auth"]})
        except ValueError:
            code = 0
        else:
            code = transport(subscription.model_dump(), payload)
        with connect(settings) as db:
            if code is None:
                state, error = "uncertain", "no_delivery_response"
                result["uncertain"] += 1
            elif 200 <= code < 300:
                state, error = "sent", None
                result["sent"] += 1
            elif code in {404, 410}:
                db.execute(
                    "DELETE FROM subscriptions WHERE endpoint = ? AND p256dh = ? AND auth = ?",
                    (endpoint, row["p256dh"], row["auth"]),
                )
                state, error = "expired", f"http_{code}"
                result["removed"] += 1
            else:
                state, error = "retry", f"http_{code}" if code else "transport_failed"
                result["failed"] += 1
            db.execute(
                "UPDATE deliveries SET state = ?, error = ? WHERE day = ? AND endpoint_digest = ?",
                (state, error, day, digest),
            )
    return result
