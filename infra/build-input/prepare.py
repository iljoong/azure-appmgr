import gzip
import io
import json
import os
import re
import shutil
import sys
import tarfile
from pathlib import Path
from urllib.parse import urlparse


MIB = 1024 * 1024
EXCLUDED = {".git", ".github", ".dockerignore", "Dockerfile", ".npmrc", ".netrc",
            "node_modules", "dist", ".vite", "registration"}


def stage(source, root, app):
    if not re.fullmatch(r"[a-z][a-z0-9-]{0,29}[a-z0-9]", app) or "--" in app or len(source) > 32 * MIB:
        raise ValueError("Invalid app or source size")
    # Bound even tar metadata and padding before letting tarfile parse them.
    with gzip.GzipFile(fileobj=io.BytesIO(source)) as stream:
        raw = stream.read(128 * MIB + 1)
    if len(raw) > 128 * MIB:
        raise ValueError("Inflated source limit exceeded")
    root.mkdir(exist_ok=False)
    app_root = root / "app"
    app_root.mkdir()
    seen = set()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:") as archive:
        count = 0
        for item in archive:
            parts = item.name.split("/")
            if (not all(p and p not in (".", "..") and not re.search(r'[\\:\x00-\x1f]', p)
                        for p in parts) or item.name.casefold() in seen or
                    item.type not in (tarfile.REGTYPE, tarfile.AREGTYPE, tarfile.DIRTYPE)
                    or item.sparse is not None or len(seen) >= 10000):
                raise ValueError("Unsupported archive member")
            seen.add(item.name.casefold())
            if not item.isdir():
                count += 1
                if count > 5000:
                    raise ValueError("Too many files")
            if any(p in EXCLUDED or p.startswith(".env") or p.endswith((".pem", ".key", ".pfx"))
                   for p in parts):
                continue
            target = app_root.joinpath(*parts)
            if item.isdir():
                target.mkdir(parents=True, exist_ok=True)
            else:
                target.parent.mkdir(parents=True, exist_ok=True)
                with target.open("xb") as out:
                    shutil.copyfileobj(archive.extractfile(item), out)
    if json.loads((app_root / "app.config.json").read_text(encoding="utf-8-sig")).get("app") != app:
        raise ValueError("Committed app ID mismatch")
    templates = Path(__file__).parent
    for template, name in (("app.Dockerfile", "Dockerfile"), ("nginx.conf", "default.conf")):
        (root / name).write_text((templates / template).read_text().replace("__APP__", app))


def main(container, blob, etag, app):
    from azure.core import MatchConditions
    from azure.identity import ManagedIdentityCredential
    from azure.storage.blob import BlobClient

    url = urlparse(container)
    if (url.scheme != "https" or not re.fullmatch(r"[a-z0-9]{3,24}\.blob\.core\.windows\.net", url.netloc)
            or url.path != "/upload" or url.query or url.fragment or not re.fullmatch(
                re.escape(app) + r"\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tar\.gz", blob)
            or not re.fullmatch(r"0[xX][0-9a-fA-F]+", etag)):
        raise ValueError("Invalid source reference")
    with ManagedIdentityCredential(client_id=os.environ.get("AZURE_CLIENT_ID")) as credential, \
            BlobClient.from_blob_url(f"{container}/{blob}", credential=credential) as client:
        expected = f'"{etag}"'
        props = client.get_blob_properties()
        if props.etag != expected or not 0 < props.size <= 32 * MIB:
            raise ValueError("Source changed or too large")
        source = client.download_blob(etag=expected, match_condition=MatchConditions.IfNotModified).readall()
    stage(source, Path("context"), app)


if __name__ == "__main__":
    main(*sys.argv[1:])
