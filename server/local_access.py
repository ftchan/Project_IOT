"""Loopback access for APIs that use workstation resources."""

from urllib.parse import urlsplit

from fastapi import HTTPException, Request

LOCAL = {"localhost", "127.0.0.1", "::1"}


def is_local(connection):
    host = connection.headers.get("host", "")
    origin = connection.headers.get("origin")
    try:
        return (
            connection.client is not None and connection.client.host in LOCAL
            and urlsplit(f"//{host}").hostname in LOCAL
            and (origin is None or urlsplit(origin).netloc == host and urlsplit(origin).scheme in {"http", "https"})
        )
    except ValueError:
        return False


def require_local(request: Request):
    if not is_local(request):
        raise HTTPException(403, "工作站操作仅对本机开放。")
