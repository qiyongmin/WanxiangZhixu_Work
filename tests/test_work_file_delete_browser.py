"""End-to-end acceptance using only a new temporary source-only showcase."""
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import urlopen
ROOT=Path(__file__).resolve().parents[1]
sys.path.insert(0,str(ROOT/"tools"))
from work_demo_showcase import create_showcase, isolated_env

class FileDeleteBrowser(unittest.TestCase):
    @unittest.skipUnless(os.getenv("KB_WORK_PLAYWRIGHT_PATH"),"Set Playwright module path")
    def test_isolated_browser(self):
        with tempfile.TemporaryDirectory(prefix="kbw-file-delete-browser-") as tmp:
            clone=Path(tmp)/"source"
            create_showcase(clone)
            env=isolated_env()
            env["KB_WORK_PLAYWRIGHT_PATH"]=os.environ["KB_WORK_PLAYWRIGHT_PATH"]
            env.update({"KB_FILE_HUB_LIBRARY":str(clone/"library"),"KB_FILE_HUB_DATA":str(clone/"content/file-hub"),
                        "KB_WORK_HUB_DB":str(clone/"content/work-hub/work.sqlite3"),"PYTHONPATH":str(clone/"tools")})
            fixture="""import json
import file_hub as hub
import work_hub_nodes as nodes
import work_hub_store as store
root,child,task='demo-orion','demo-orion-review','demo-orion-task-a'
hub.folder_create('Projects/DeleteQA')
ids={}
for name in ('delete-me.txt','missing-me.txt'):
 fid=hub.upload('Projects/DeleteQA',name,b'Synthetic browser test file')['id']
 ids[name]=fid
 for owner in (root,child):
  nodes.material_add({'id':owner,'baseRevision':store.get_record(owner)['revision'],'type':'file','fileId':fid,'title':name})
 hub.link(fid,'task',task,'reference')
nodes.node_update({'id':root,'baseRevision':store.get_record(root)['revision'],'changes':{'resourceLinks':[
 {'id':'shortcut-'+'1'*32,'kind':'link','title':'Example reference','target':'https://example.com/a/long/reference/path'},
 {'id':'shortcut-'+'2'*32,'kind':'folder','title':'Example folder','target':'/tmp/example-folder'}]}})
print(json.dumps(ids))
"""
            raw=subprocess.check_output([sys.executable,"-c",fixture],cwd=clone,env=env,text=True)
            ids=json.loads(raw)
            subprocess.run(["npm","--prefix","web","ci","--offline","--ignore-scripts"],cwd=clone,env=env,check=True,capture_output=True)
            subprocess.run(["npm","--prefix","web","run","build"],cwd=clone,env=env,check=True,capture_output=True)
            with socket.socket() as sock:
                sock.bind(("127.0.0.1",0));port=sock.getsockname()[1]
            base=f"http://127.0.0.1:{port}"
            with tempfile.TemporaryFile() as log:
                server=subprocess.Popen(["bash","start.sh",str(port),"--foreground","--no-restart","--no-browser"],cwd=clone,env=env,stdout=log,stderr=log)
                try:
                    for _ in range(100):
                        if server.poll() is not None:
                            log.seek(0);self.fail(log.read().decode(errors="replace")[-2000:])
                        try:
                            with urlopen(base+"/api/work-hub?view=tree",timeout=1) as response:
                                if json.load(response)["data"]["nodes"]:break
                        except OSError:pass
                        time.sleep(.2)
                    else:self.fail("Isolated server unavailable")
                    args={"base":base,"rootId":"demo-orion","childId":"demo-orion-review","taskId":"demo-orion-task-a",
                          "deleteId":ids["delete-me.txt"],"missingId":ids["missing-me.txt"],"sourceDir":str(clone/"library/Projects/DeleteQA")}
                    result=subprocess.run(["node","tests/work_file_delete.browser.cjs",json.dumps(args)],cwd=clone,env=env,text=True,capture_output=True,timeout=100)
                    print(result.stdout);self.assertEqual(result.returncode,0,result.stderr)
                finally:
                    server.terminate()
                    try:server.wait(timeout=5)
                    except subprocess.TimeoutExpired:server.kill();server.wait()
