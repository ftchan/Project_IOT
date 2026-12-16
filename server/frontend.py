import re

from fastapi.staticfiles import StaticFiles


# Vite emits assets/<name>-<8 character content hash>.<extension>.
_HASHED_ASSET = re.compile(r"assets/[^/]+-[A-Za-z0-9_-]{8}\.[A-Za-z0-9]+")


class FrontendFiles(StaticFiles):
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        if response.status_code in (200, 206, 304):
            if _HASHED_ASSET.fullmatch(path.replace("\\", "/")):
                response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
            else:
                response.headers["Cache-Control"] = "no-cache"
        return response
