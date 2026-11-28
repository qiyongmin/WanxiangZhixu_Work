"""Real Chromium acceptance on a newly initialized synthetic external Data Root.
Does not copy, read or write any production business data; server foreground only."""
import json
import os
from pathlib import Path
import socket
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from urllib.request import urlopen

ROOT=Path(__file__).resolve().parents[1]

class SourceOnlyV36(unittest.TestCase):
    """Clean source allowlist copy; deliberately makes no Git commit at all."""
    def test_fresh_source_copy(self):
        sys.path.insert(0,str(ROOT/'tools'))
        import gitlab_preflight
        import work_source_audit
        selected=gitlab_preflight.source_paths()
        self.assertTrue(work_source_audit.scan(ROOT,selected)['passAutomatedChecks'])
        self.assertFalse(any(p.startswith(('content/','library/','projects/','.backups/','.maintenance/','data/','.agents/')) for p in selected))
        with tempfile.TemporaryDirectory(prefix='kbw-v36-source-') as tmp:
            copy=Path(tmp)
            for relative in selected:
                dest=copy/relative;dest.parent.mkdir(parents=True,exist_ok=True);shutil.copy2(ROOT/relative,dest)
            self.assertFalse((copy/'.git').exists())
            def run(cmd):
                proc=subprocess.run(cmd,cwd=copy,capture_output=True,text=True,timeout=120)
                self.assertEqual(proc.returncode,0,proc.stderr[-1800:])
                return proc.stdout
            report=json.loads(run([sys.executable,'tools/work_init.py']))
            self.assertEqual(report['records'],0)
            with sqlite3.connect(copy/'content/work-hub/work.sqlite3') as con:
                self.assertEqual(con.execute('SELECT count(*) FROM work_note_v36_event_documents').fetchone()[0],0)
            run([sys.executable,'-m','unittest','tests.test_work_notebook_v36','-q'])
            run(['npm','--prefix','web','ci','--offline','--ignore-scripts'])
            run(['npm','--prefix','web','run','build'])
            self.assertTrue((copy/'app/index.html').exists())
            sample=json.loads(run([sys.executable,'tools/work_demo.py','--confirm-synthetic-demo']))
            self.assertEqual((sample['eventCount'],sample['eventDocumentCount']),(1,1))
            print('PASS clean source-only copy: '+str(len(selected))+' files, fresh V3.6 schema, offline build, synthetic demo, no Git commit')

class BrowserV36(unittest.TestCase):
    @unittest.skipUnless(os.getenv('KB_WORK_PLAYWRIGHT_PATH'),'Set local Playwright installation')
    def test_synthetic_browser(self):
        with tempfile.TemporaryDirectory(prefix='kbw-v36-browser-') as tmp:
            root=Path(tmp)/'instance'
            subprocess.run([sys.executable,'tools/work_instance_paths.py','init','--path',str(root)],cwd=ROOT,check=True,capture_output=True)
            env={**os.environ,'KB_WORK_DATA_ROOT':str(root),'KB_SITE_PROFILE':'work',
                'KB_WORK_HUB_DB':str(root/'content/work-hub/work.sqlite3'),
                'KB_WORK_HUB_MEDIA':str(root/'content/work-hub/media'),
                'KB_FILE_HUB_LIBRARY':str(root/'library'),'KB_FILE_HUB_DATA':str(root/'content/file-hub')}
            subprocess.run([sys.executable,'tools/work_demo.py','--root',str(root),'--confirm-synthetic-demo'],cwd=ROOT,env=env,check=True,capture_output=True)
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
            base=f'http://127.0.0.1:{port}'
            with tempfile.TemporaryFile() as log:
                server=subprocess.Popen(['bash','start.sh',str(port),'--foreground','--no-restart','--no-browser'],cwd=ROOT,env=env,stdout=log,stderr=log)
                try:
                    for i in range(80):
                        if server.poll() is not None:
                            log.seek(0);self.fail(log.read().decode(errors='replace')[-1800:])
                        try:
                            with urlopen(base+'/api/work-hub?view=notebook-v36-status',timeout=2) as response:
                                if json.load(response)['data']['ready']:break
                        except OSError:pass
                        time.sleep(.2)
                    else:self.fail('Isolated server did not start')
                    proc=subprocess.run(['node','tests/work_notebook_v36.browser.cjs'],cwd=ROOT,env={**env,'KB_WORK_BASE_URL':base,'KB_WORK_V36_READONLY':'0'},capture_output=True,text=True,timeout=125)
                    print(proc.stdout)
                    self.assertEqual(proc.returncode,0,proc.stderr)
                finally:
                    server.terminate()
                    try:server.wait(timeout=5)
                    except subprocess.TimeoutExpired:server.kill();server.wait()
