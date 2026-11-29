"""Fail-closed Interactive Preview: rootless Bubblewrap + disposable Chromium.
Only explicit preview requests execute HTML JS; no host files or network are mounted.
"""
from __future__ import annotations
import base64
import json
import os
from pathlib import Path
import shutil
import subprocess
import threading
import work_resources as store
import work_resource_preview as preview
from work_project_skill_workspace import normalize

LIMIT=threading.BoundedSemaphore(1)
ROOT=Path(__file__).resolve().parent

def browser_path():
    explicit=os.environ.get("KB_WORK_PREVIEW_BROWSER")
    if explicit:
        path=Path(explicit).expanduser().resolve()
        if path.is_file() and os.access(path,os.X_OK):return path
        return None
    for name in ("chromium","chromium-browser","google-chrome"):
        found=shutil.which(name)
        if found:return Path(found).resolve()
    for path in sorted((Path.home()/".cache/ms-playwright").glob("chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell"),reverse=True):
        if path.is_file() and os.access(path,os.X_OK):return path.resolve()
    return None

def capability():
    return bool(shutil.which("bwrap") and shutil.which("node") and browser_path() and os.name=="posix")

def command():
    browser=browser_path()
    bwrap=shutil.which("bwrap")
    node=shutil.which("node")
    if not browser or not bwrap or not node:
        raise store.ResourceError("interactive_preview_runtime_unavailable",503)
    runner=ROOT/"work_skill_preview_runner.cjs"
    if not runner.is_file():raise store.ResourceError("interactive_preview_runtime_unavailable",503)
    # The sandbox sees only public system binaries/libs and the selected browser
    # installation. Never bind a user's home, checkout, data root or network.
    args=[bwrap,"--unshare-all","--die-with-parent","--new-session","--cap-drop","ALL"]
    for folder in ("/usr","/lib","/lib64","/bin","/etc/fonts","/etc/ld.so.cache"):
        if Path(folder).exists():args+=["--ro-bind",folder,folder]
    if str(browser).startswith("/usr/"):
        binary=str(browser)
    else:
        if browser.name not in ("chrome-headless-shell","chrome","chromium") or not (browser.parent/"icudtl.dat").is_file():
            raise store.ResourceError("interactive_preview_browser_layout_untrusted",503)
        args+=["--ro-bind",str(browser.parent),"/browser"]
        binary="/browser/"+browser.name
    args+=["--ro-bind",str(runner),"/runner.cjs","--proc","/proc","--dev","/dev",
           "--tmpfs","/tmp","--tmpfs","/run","--clearenv","--setenv","PATH","/usr/bin:/bin",
           "--setenv","HOME","/tmp","--setenv","XDG_RUNTIME_DIR","/tmp","--setenv","KBW_PREVIEW_BROWSER",binary,
           "--chdir","/tmp","--",node,"/runner.cjs"]
    return args

def render(body):
    if body.get("confirmation")!="Run HTML in isolated preview":
        raise store.ResourceError("explicit_preview_confirmation_required",403)
    files=body.get("files")
    entry=body.get("entry")
    # HTML may be selected in a non-Skill resource too, but this dedicated API
    # accepts Skills only and uses the same bounded package validator.
    actual,_=normalize(files,[])
    if not isinstance(entry,str) or not entry.lower().endswith((".html",".htm")) or entry not in actual:
        raise store.ResourceError("invalid_preview_entry")
    if not isinstance(files[entry],str):
        raise store.ResourceError("html_not_utf8",422)
    width,height=body.get("width",1000),body.get("height",640)
    if type(width) is not int or type(height) is not int or not 320<=width<=1280 or not 240<=height<=900:
        raise store.ResourceError("invalid_preview_size")
    events=body.get("events",[])
    if not isinstance(events,list) or len(events)>24:raise store.ResourceError("preview_event_limit",413)
    for event in events:
        if not isinstance(event,dict):raise store.ResourceError("invalid_preview_event")
        kind=event.get("type")
        if kind=="click":
            if type(event.get("x")) is not int or type(event.get("y")) is not int or not 0<=event["x"]<width or not 0<=event["y"]<height:
                raise store.ResourceError("invalid_preview_event")
        elif kind=="scroll":
            if type(event.get("delta")) is not int or not -1600<=event["delta"]<=1600:raise store.ResourceError("invalid_preview_event")
        elif kind=="text":
            if not isinstance(event.get("text"),str) or len(event["text"])>512:raise store.ResourceError("invalid_preview_event")
        elif kind=="key":
            if event.get("key") not in {"Enter","Tab","Escape","Backspace","ArrowDown","ArrowUp","ArrowLeft","ArrowRight"}:raise store.ResourceError("invalid_preview_event")
        else:raise store.ResourceError("invalid_preview_event")
    members=[{"path":p,"encoding":"utf8" if isinstance(files[p],str) else "base64",
              "content":files[p] if isinstance(files[p],str) else base64.b64encode(raw).decode()}
             for p,raw in actual.items()]
    document=preview.render_package({"entry":entry,"files":members})
    # Network isolation is enforced by the OS, not by HTML policy alone.
    if len(document.encode())>22_000_000:raise store.ResourceError("preview_package_limit",413)
    if not LIMIT.acquire(blocking=False):raise store.ResourceError("interactive_preview_busy",409)
    try:
        try:
            result=subprocess.run(command(),input=json.dumps({"html":document,"events":events,"width":width,"height":height}),
                 stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,timeout=18,check=False)
        except (OSError,subprocess.TimeoutExpired):
            raise store.ResourceError("isolated_preview_unavailable",503) from None
        if result.returncode or len(result.stdout)>8_000_000:
            raise store.ResourceError("isolated_preview_unavailable",503)
        try:data=json.loads(result.stdout)
        except ValueError:raise store.ResourceError("isolated_preview_unavailable",503) from None
        if not data.get("isolated") or not isinstance(data.get("png"),str):
            raise store.ResourceError("isolated_preview_unavailable",503)
        return data
    finally:LIMIT.release()
