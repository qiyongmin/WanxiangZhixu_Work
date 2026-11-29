"""Strict reviewed-image gate; exact names and metadata-free still WebP only.

The optional SVG transport wraps identical WebP bytes using fixed markup.
It cannot contain scripts, links, additional elements or metadata.
"""
from __future__ import annotations

import base64
import hashlib
import json
from pathlib import Path
import re
import struct

SCENES = ("hero", "cockpit", "kanban", "tasks", "project", "notebook", "timeline",
          "materials", "ai-resources", "dark-mode", "responsive")
DIRECTORY = "docs/screenshots/"
MANIFEST = DIRECTORY + "manifest.json"
ALLOWED = {DIRECTORY+scene+ext for scene in SCENES for ext in (".webp", ".svg")}
MAX_IMAGE = 700_000
MAX_TOTAL = 5_000_000


def dimensions(data: bytes):
    """Check a single still VP8 WebP chunk; reject metadata, alpha and animation."""
    if len(data)<30 or data[:4]!=b"RIFF" or data[8:12]!=b"WEBP":
        raise ValueError("Invalid WebP container")
    if struct.unpack_from("<I",data,4)[0]+8 != len(data):
        raise ValueError("Invalid WebP container length")
    if data[12:16]!=b"VP8 ":
        raise ValueError("Only metadata-free still VP8 WebP is allowed")
    chunk=struct.unpack_from("<I",data,16)[0]
    if 20+chunk+(chunk%2)!=len(data) or chunk<10 or data[23:26]!=b"\x9d\x01\x2a":
        raise ValueError("Unexpected WebP chunk or trailing metadata")
    width,height=struct.unpack_from("<HH",data,26)
    return width&0x3fff,height&0x3fff


def wrapper(data: bytes):
    width,height=dimensions(data)
    encoded=base64.b64encode(data).decode("ascii")
    return (f'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
            f'width="{width}" height="{height}" viewBox="0 0 {width} {height}">'
            f'<image width="{width}" height="{height}" xlink:href="data:image/webp;base64,{encoded}"/>'
            '</svg>\n')


def read_pixels(path: Path):
    if path.is_symlink() or not path.is_file() or path.stat().st_size>MAX_IMAGE:
        raise ValueError("Missing or oversized image")
    raw=path.read_bytes()
    if path.suffix==".webp":
        data=raw
    elif path.suffix==".svg":
        match=re.fullmatch(rb'<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" '
                           rb'width="[0-9]+" height="[0-9]+" viewBox="0 0 [0-9]+ [0-9]+">'
                           rb'<image width="[0-9]+" height="[0-9]+" xlink:href="data:image/webp;base64,([A-Za-z0-9+/=]+)"/>'
                           rb'</svg>\n',raw)
        if not match:
            raise ValueError("Unexpected SVG wrapper markup")
        data=base64.b64decode(match[1],validate=True)
        if wrapper(data).encode("ascii")!=raw:
            raise ValueError("Noncanonical SVG wrapper")
    else:
        raise ValueError("Unsupported screenshot format")
    return raw,data,dimensions(data)


def review(root: Path, selected):
    paths=set(selected)
    assets={p for p in paths if p.startswith(DIRECTORY) and p!=MANIFEST}
    if not assets and MANIFEST not in paths:
        return {"pass":True,"approved":[],"issues":[]}
    errors=[]; approved=[]
    def issue(path,kind):
        errors.append({"path":path,"line":0,"type":kind})
    for path in sorted(assets-ALLOWED):
        issue(path,"unknown_screenshot")
    try:
        mf=root/MANIFEST
        if MANIFEST not in paths or mf.is_symlink() or not mf.is_file() or mf.stat().st_size>30_000:
            raise ValueError("Missing screenshot manifest")
        manifest=json.loads(mf.read_text(encoding="utf-8"))
        if set(manifest)!={"schemaVersion","dataset","assets"} or manifest["schemaVersion"]!=1 or manifest["dataset"]!="synthetic-demo-v2":
            raise ValueError("Unexpected screenshot manifest")
        rows=manifest["assets"]
        if not isinstance(rows,list) or len(rows)!=len(SCENES):
            raise ValueError("Incomplete screenshot manifest")
        if {row["scene"] for row in rows}!=set(SCENES) or len({row["file"] for row in rows})!=len(SCENES):
            raise ValueError("Missing or duplicate screenshot scene")
        expected={DIRECTORY+row["file"] for row in rows}
        if expected!=assets or expected-ALLOWED:
            raise ValueError("Unexpected screenshot selection")
    except (OSError,ValueError,TypeError,KeyError):
        issue(MANIFEST,"invalid_screenshot_manifest")
        return {"pass":False,"approved":[],"issues":errors}
    total=0
    for row in rows:
        path=DIRECTORY+row["file"]
        try:
            if set(row)!={"file","scene","source","width","height","sha256","metadataSanitized","reviewStatus","pixelSha256"}:
                raise ValueError("Unexpected fields")
            if Path(row["file"]).stem!=row["scene"] or row["source"]!="isolated-browser-capture":
                raise ValueError("Unexpected provenance")
            if row["reviewStatus"]!="reviewed" or row["metadataSanitized"] is not True:
                raise ValueError("Image review pending")
            raw,data,(width,height)=read_pixels(root/path)
            if (width,height)!=(row["width"],row["height"]) or not (1440<=width<=1920 and 800<=height<=1440):
                raise ValueError("Image dimensions outside the contract")
            if hashlib.sha256(raw).hexdigest()!=row["sha256"] or hashlib.sha256(data).hexdigest()!=row["pixelSha256"]:
                raise ValueError("Screenshot hash mismatch")
            total+=len(raw)
            approved.append(path)
        except (OSError,ValueError,TypeError,KeyError,struct.error):
            issue(path,"screenshot_review_failed")
    if total>MAX_TOTAL:
        issue(MANIFEST,"screenshot_total_size_exceeded")
    return {"pass":not errors,"approved":approved if not errors else [],"issues":errors}
