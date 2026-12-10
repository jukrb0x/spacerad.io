#!/usr/bin/env python3
"""Fetch external CC0 textures and HDRI required by scripts/blender/build_pub.py."""

from __future__ import annotations

import argparse
import io
import json
import sys
import urllib.request
import zipfile
from pathlib import Path

ASSETS_DIR = Path(__file__).resolve().parent / "assets"
USER_AGENT = "spaceradio-pub-assets/1.0"

POLYHAVEN_HDRI = (
    "warm_bar",
    "2k",
    ASSETS_DIR / "hdri" / "warm_bar_2k.hdr",
)

POLYHAVEN_TEXTURES = (
    ("oak_wood_planks", ASSETS_DIR / "textures_v2" / "oak_wood_planks"),
    ("painted_plaster_wall", ASSETS_DIR / "textures_v2" / "painted_plaster_wall"),
    ("wood_cabinet_worn_long", ASSETS_DIR / "textures_v2" / "wood_cabinet_worn_long"),
    ("wood_floor_worn", ASSETS_DIR / "textures_v2" / "wood_floor_worn"),
    ("wood_table_worn", ASSETS_DIR / "textures_v2" / "wood_table_worn"),
    ("long_white_tiles", ASSETS_DIR / "textures" / "long_white_tiles"),
)
POLYHAVEN_MAPS = ("Diffuse", "Rough", "AO", "nor_gl")

AMBIENTCG_TEXTURES = (
    ("Metal007", ("Color", "Metalness", "NormalGL", "Roughness")),
    ("Metal009", ("Color", "Metalness", "NormalGL", "Roughness")),
    ("Fingerprints009", ("Roughness",)),
)


def fetch_bytes(url: str) -> bytes:
    req = urllib.request.Request(url, headers={"User-Agent": USER_AGENT})
    with urllib.request.urlopen(req, timeout=60) as resp:
        return resp.read()


def write_atomic(dest: Path, data: bytes) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp = dest.with_suffix(dest.suffix + ".part")
    tmp.write_bytes(data)
    tmp.replace(dest)


def expected_files() -> list[Path]:
    files = [
        ASSETS_DIR / "london_street_night.jpg",
        POLYHAVEN_HDRI[2],
    ]
    for _, folder in POLYHAVEN_TEXTURES:
        files.extend(folder / f"{stem}.jpg" for stem in POLYHAVEN_MAPS)
    for asset_id, stems in AMBIENTCG_TEXTURES:
        folder = ASSETS_DIR / "textures_v2" / asset_id
        files.extend(folder / f"{asset_id}_2K-JPG_{stem}.jpg" for stem in stems)
    return files


def sync_polyhaven_hdri(force: bool) -> None:
    asset_id, resolution, dest = POLYHAVEN_HDRI
    if dest.is_file() and not force:
        return
    meta = json.loads(fetch_bytes(f"https://api.polyhaven.com/files/{asset_id}"))
    url = meta["hdri"][resolution]["hdr"]["url"]
    print(f"Downloading {dest.relative_to(ASSETS_DIR)} <- Poly Haven ({asset_id})")
    write_atomic(dest, fetch_bytes(url))


def sync_polyhaven_textures(force: bool) -> None:
    for asset_id, folder in POLYHAVEN_TEXTURES:
        missing = [
            stem for stem in POLYHAVEN_MAPS if force or not (folder / f"{stem}.jpg").is_file()
        ]
        if not missing:
            continue
        meta = json.loads(fetch_bytes(f"https://api.polyhaven.com/files/{asset_id}"))
        for stem in missing:
            url = meta[stem]["2k"]["jpg"]["url"]
            dest = folder / f"{stem}.jpg"
            print(f"Downloading {dest.relative_to(ASSETS_DIR)} <- Poly Haven ({asset_id})")
            write_atomic(dest, fetch_bytes(url))


def sync_ambientcg_textures(force: bool) -> None:
    for asset_id, stems in AMBIENTCG_TEXTURES:
        folder = ASSETS_DIR / "textures_v2" / asset_id
        wanted = {f"{asset_id}_2K-JPG_{stem}.jpg" for stem in stems}
        missing = [name for name in sorted(wanted) if force or not (folder / name).is_file()]
        if not missing:
            continue
        url = f"https://ambientcg.com/get?file={asset_id}_2K-JPG.zip"
        print(f"Downloading {asset_id} ({len(missing)} maps) <- ambientCG")
        archive = fetch_bytes(url)
        with zipfile.ZipFile(io.BytesIO(archive)) as zf:
            for member in zf.infolist():
                name = Path(member.filename).name
                if name in missing and not member.is_dir():
                    write_atomic(folder / name, zf.read(member))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify all required Blender source assets exist without downloading.",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Re-download CC0 assets even if already present locally.",
    )
    args = parser.parse_args()

    if not args.check:
        sync_polyhaven_hdri(args.force)
        sync_polyhaven_textures(args.force)
        sync_ambientcg_textures(args.force)

    missing = [path for path in expected_files() if not path.is_file()]
    if missing:
        print("Missing Blender source assets:", file=sys.stderr)
        for path in missing:
            print(f"  - {path.relative_to(ASSETS_DIR.parent)}", file=sys.stderr)
        return 1

    print(f"All {len(expected_files())} required Blender source assets are present.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
