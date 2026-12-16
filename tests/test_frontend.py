from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import IsolatedAsyncioTestCase

from server.frontend import FrontendFiles


class FrontendCacheTest(IsolatedAsyncioTestCase):
    async def test_only_versioned_assets_are_immutable(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "assets").mkdir()
            files = FrontendFiles(directory=root, html=True)
            scope = {"type": "http", "method": "GET", "headers": []}
            for path in ("assets/index-Dq-2t_BP.js", "assets/工作台-BxNkIiwi.glb", "assets/main-12345678.css"):
                (root / path).write_bytes(b"content")
                response = await files.get_response(path, scope)
                self.assertEqual(response.headers["cache-control"], "public, max-age=31536000, immutable")
                cached = await files.get_response(path, {
                    **scope, "headers": [(b"if-none-match", response.headers["etag"].encode())],
                })
                self.assertEqual(cached.status_code, 304)
                self.assertEqual(cached.headers["cache-control"], response.headers["cache-control"])
            for path in ("index.html", "speech-input-worklet.js", "assets/nohash.js", "assets/model.glb"):
                (root / path).write_bytes(b"content")
                response = await files.get_response(path, scope)
                self.assertEqual(response.headers["cache-control"], "no-cache")
