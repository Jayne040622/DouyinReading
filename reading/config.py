import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

DOUYIN_ORIGIN = "https://www.douyin.com"
VIDEO_ID = re.compile(r"[0-9]{10,25}")


def path_env(name: str, default: str) -> Path:
    return Path(os.environ.get(name, default)).expanduser().resolve()


@dataclass(frozen=True)
class Settings:
    data_dir: Path
    origin: str = "http://127.0.0.1:8000"
    owner_password: str = field(default="", repr=False)
    timezone: ZoneInfo = field(default_factory=lambda: ZoneInfo("Asia/Hong_Kong"))
    vapid_key: Path | None = None
    vapid_subject: str = ""

    def __post_init__(self):
        url = urlsplit(self.origin)
        loopback = url.hostname in {"localhost", "127.0.0.1", "::1"}
        if (not url.hostname or url.username is not None
                or self.origin != f"{url.scheme}://{url.netloc}"
                or (url.scheme != "https" and not (url.scheme == "http" and loopback))):
            raise ValueError("DR_ORIGIN must be the canonical HTTPS origin (HTTP loopback for tests)")

    @classmethod
    def from_env(cls):
        return cls(
            data_dir=path_env("DR_DATA_DIR", "./data"),
            origin=os.environ.get("DR_ORIGIN", "http://127.0.0.1:8000"),
            owner_password=os.environ.get("DR_OWNER_PASSWORD", ""),
            timezone=ZoneInfo(os.environ.get("DR_TIMEZONE", "Asia/Hong_Kong")),
            vapid_key=path_env("DR_VAPID_KEY", "") if os.environ.get("DR_VAPID_KEY") else None,
            vapid_subject=os.environ.get("DR_VAPID_SUBJECT", ""),
        )

    def job(self, video_id: str) -> Path:
        return self.data_dir / "jobs" / video_id
