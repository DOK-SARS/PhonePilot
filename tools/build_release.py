# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Build offline from reviewed paths. Run with Python 3.11+ from any directory."""
from pathlib import Path
import struct
import tomllib
import zlib
import zipfile

ROOT = Path(__file__).resolve().parents[1]
ADDON = ROOT / "phone_camera"
manifest = tomllib.loads((ADDON / "blender_manifest.toml").read_text(encoding="utf8"))
output = ROOT / "dist"
output.mkdir(exist_ok=True)

def icon():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = bytearray()
    for y in range(512):
        rows.append(0)
        for x in range(512):
            frame = 74 <= x < 438 and 137 <= y < 375 and not (90 <= x < 422 and 153 <= y < 359)
            lens = 42**2 < (x-256)**2 + (y-256)**2 < 58**2
            rows.extend((181, 226, 244) if frame or lens else (32, 38, 44))
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">2I5B",512,512,8,2,0,0,0)) + chunk(b"IDAT", zlib.compress(rows,9)) + chunk(b"IEND",b"")

files = {"blender_manifest.toml": ADDON / "blender_manifest.toml"}
for name in "__init__ control_stream framing lan_server mobile_runtime navigation preview_quality setup_https studio titan_camera video_export video_export_worker".split():
    files[name + ".py"] = ADDON / (name + ".py")
for name in "LUCIDE-LICENSE.txt app.js control.js export.js follow.js glass.css glass.js guide.js index.html input.js layout.js manifest.webmanifest motion.js studio.js style.css".split():
    files["web/"+name] = ADDON / "web" / name
for name in manifest["wheels"]:
    files[name.removeprefix("./")] = ADDON / name
for name in ["LICENSE","CREDITS.md","PRIVACY.md","THIRD_PARTY_NOTICES.md"]:
    files[name] = ROOT / name
for file in (ROOT/"licenses").rglob("*"):
    if file.is_file(): files[file.relative_to(ROOT).as_posix()] = file
with zipfile.ZipFile(output / ("PhonePilot-"+manifest["version"]+".zip"),"w",zipfile.ZIP_DEFLATED) as archive:
    for name,file in sorted(files.items()): archive.write(file,name)
    archive.writestr("web/app-icon.png",icon())
with zipfile.ZipFile(archive.filename) as check:
    assert check.testzip() is None
