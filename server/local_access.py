"""Access checks for workstation resources and the shared annotation studio."""

from ipaddress import ip_address, ip_network
from urllib.parse import urlsplit

from fastapi import HTTPException, Request

LOCAL = {"localhost", "127.0.0.1", "::1"}
LAN_NETWORKS = tuple(map(ip_network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
                                     "169.254.0.0/16", "fc00::/7", "fe80::/10")))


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


def require_monitor_or_local(request: Request):
    # DisplayOnly marks only the explicitly allowed, same-origin LAN reads.
    if request.method != "GET" or not getattr(request.state, "lan_monitor", False):
        require_local(request)


def _lan_address(value):
    try:
        address = ip_address(value)
    except ValueError:
        return False
    address = getattr(address, "ipv4_mapped", None) or address
    return any(address in network for network in LAN_NETWORKS)


def is_lan(connection):
    # Use the ASGI peer, never an arbitrary forwarding header supplied by a browser.
    host = connection.headers.get("host", "")
    try:
        destination = urlsplit("//" + host).hostname
    except ValueError:
        destination = None
    return bool(connection.client and _lan_address(connection.client.host) and _lan_address(destination))


def require_shared_access(request: Request, resource: str):
    if is_local(request):
        return
    host = request.headers.get("host", "")
    origin = request.headers.get("origin")
    if not is_lan(request):
        raise HTTPException(403, f"请通过工作站的内网 IP 地址访问{resource}。")
    if (request.headers.get("sec-fetch-site", "same-origin") != "same-origin"
            or (origin is None and request.method != "GET")
            or (origin is not None and origin not in (f"http://{host}", f"https://{host}"))):
        raise HTTPException(403, f"请在工作站提供的{resource}页面操作。")


def require_annotation_access(request: Request):
    require_shared_access(request, "视觉标注")


def require_knowledge(request: Request):
    require_shared_access(request, "工艺知识库")
