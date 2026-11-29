"""Generate review-ready screenshots from a disposable source-only showcase.

Requires Pillow, Node.js, npm and an installed Playwright Chromium.
Generation never writes the project checkout, changes Git, or accesses a live
workspace. Output is a new directory outside the source checkout.
"""
from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import socket
import subprocess
import tempfile
import time
from urllib.request import urlopen
import os

from work_demo_showcase import create_showcase, isolated_env

ROOT = Path(__file__).resolve().parents[1]
SCENES = ("hero", "cockpit", "kanban", "tasks", "project", "notebook", "timeline",
          "materials", "ai-resources", "dark-mode", "responsive")

def generate(destination: Path):
    from PIL import Image, ImageDraw, ImageFont
    destination = destination.expanduser().resolve()
    if destination.exists() or not destination.parent.is_dir():
        raise ValueError("Choose a new directory under an existing parent")
    if destination.is_relative_to(ROOT) or ROOT.is_relative_to(destination):
        raise ValueError("Use an external screenshot review directory")
    env = isolated_env()
    # Only the optional browser module path may be passed through, never a data path.
    if os.environ.get("KB_WORK_PLAYWRIGHT_PATH"):
        env["KB_WORK_PLAYWRIGHT_PATH"] = os.environ["KB_WORK_PLAYWRIGHT_PATH"]
    with tempfile.TemporaryDirectory(prefix="kbw-screenshot-") as tmp:
        tmp = Path(tmp)
        clone = tmp / "workspace"
        dataset = create_showcase(clone)
        subprocess.run(["npm","--prefix","web","ci","--offline","--ignore-scripts"],cwd=clone,env=env,check=True)
        subprocess.run(["npm","--prefix","web","run","build"],cwd=clone,env=env,check=True)
        raw = tmp / "raw"
        raw.mkdir()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1",0))
            port = sock.getsockname()[1]
        base = f"http://127.0.0.1:{port}"
        with tempfile.TemporaryFile() as log:
            server = subprocess.Popen(["bash","start.sh",str(port),"--foreground","--no-restart","--no-browser"],
                                      cwd=clone,env=env,stdout=log,stderr=log)
            try:
                for _ in range(120):
                    if server.poll() is not None:
                        log.seek(0)
                        raise RuntimeError("Isolated server failed: "+log.read().decode(errors="replace")[-1500:])
                    try:
                        with urlopen(base+"/api/work-hub?view=tree",timeout=1) as response:
                            tree=json.load(response)["data"]
                        if any(n["id"]==dataset["rootId"] for n in tree["nodes"]): break
                    except OSError:
                        pass
                    time.sleep(.2)
                else:
                    raise RuntimeError("Synthetic workspace not ready")
                subprocess.run(["node","tools/work_screenshot_browser.cjs",json.dumps({
                    "base":base,"dataset":dataset,"output":str(raw)})],cwd=clone,env=env,check=True,timeout=240)
            finally:
                server.terminate()
                try: server.wait(timeout=5)
                except subprocess.TimeoutExpired: server.kill(); server.wait()

        def rgb(name):
            with Image.open(raw/(name+".png")) as im:
                return im.convert("RGB")
        hero=Image.new("RGB",(1760,1140),"#eaf0f8")
        draw=ImageDraw.Draw(hero)
        font=ImageFont.load_default(size=40)
        sub=ImageFont.load_default(size=25)
        draw.text((80,45),"Wanxiang Zhixu · Work",font=font,fill="#203a5b")
        draw.text((80,100),"Organize everything. Focus on what matters.",font=sub,fill="#526781")
        desk=rgb("project")
        desk.thumbnail((1600,930))
        hero.paste(desk,((hero.width-desk.width)//2,164))
        responsive=Image.new("RGB",(1760,900),"#eaf0f8")
        desktop=rgb("project"); desktop.thumbnail((970,740))
        tablet=rgb("tablet"); tablet.thumbnail((460,780))
        phone=rgb("phone"); phone.thumbnail((240,780))
        for im,x,label in ((desktop,24,"Desktop"),(tablet,1000,"Tablet"),(phone,1500,"Phone")):
            ImageDraw.Draw(responsive).text((x,40),label,font=sub,fill="#203a5b")
            responsive.paste(im,(x,100))
        # New RGB buffers strip embedded EXIF, XMP, ICC and other source metadata.
        with tempfile.TemporaryDirectory(prefix=".kbw-image-review-",dir=destination.parent) as stage:
            folder=Path(stage)/"images"; folder.mkdir()
            entries=[]
            for name in SCENES:
                im=hero if name=="hero" else responsive if name=="responsive" else rgb(name)
                path=folder/(name+".webp")
                im.save(path,"WEBP",quality=88,method=6)
                if path.stat().st_size>500_000:
                    im.save(path,"WEBP",quality=78,method=6)
                if path.stat().st_size>500_000:
                    raise RuntimeError("Screenshot exceeds size budget: "+name)
                entries.append({"file":path.name,"scene":name,"source":"isolated-browser-capture",
                    "width":im.width,"height":im.height,"sha256":hashlib.sha256(path.read_bytes()).hexdigest(),
                    "pixelSha256":hashlib.sha256(path.read_bytes()).hexdigest(),
                    "metadataSanitized":True,"reviewStatus":"pending"})
            (folder/"manifest.json").write_text(json.dumps({"schemaVersion":1,"dataset":"synthetic-demo-v2",
                "assets":entries},indent=2)+"\n",encoding="utf-8")
            if sum((folder/e["file"]).stat().st_size for e in entries)>5_000_000:
                raise RuntimeError("Screenshot set exceeds size budget")
            if destination.exists(): raise FileExistsError(destination)
            folder.rename(destination)
        return {"dataset":dataset,"assets":len(entries),"reviewStatus":"pending",
                "totalBytes":sum((destination/e["file"]).stat().st_size for e in entries)}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--generate",action="store_true")
    parser.add_argument("--output",type=Path)
    parser.add_argument("--verify",action="store_true",help="Verify the checked-in screenshot manifest")
    args=parser.parse_args()
    if args.verify:
        if args.generate or args.output:
            parser.error("--verify cannot be combined with generation")
        from work_screenshot_assets import review
        import gitlab_preflight
        result=review(ROOT,gitlab_preflight.source_paths())
        print(json.dumps(result,indent=2))
        raise SystemExit(0 if result["pass"] and len(result["approved"])==len(SCENES) else 2)
    if not args.generate or not args.output:
        parser.error("Use --generate --output NEW_EXTERNAL_DIRECTORY")
    print(json.dumps(generate(args.output),indent=2))

if __name__=="__main__":
    main()
