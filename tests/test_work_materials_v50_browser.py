"""V5 browser acceptance on a synthetic, isolated external Work data root."""
import json, os, socket, subprocess, sys, tempfile, time, unittest
from pathlib import Path
from urllib.request import urlopen
ROOT=Path(__file__).resolve().parents[1]
class BrowserV50(unittest.TestCase):
    @unittest.skipUnless(os.getenv('KB_WORK_PLAYWRIGHT_PATH'),'Set Playwright module path')
    def test_synthetic_browser(self):
        with tempfile.TemporaryDirectory(prefix='kbw-v50-browser-') as tmp:
            root=Path(tmp)/'instance'
            subprocess.run([sys.executable,'tools/work_instance_paths.py','init','--path',str(root)],cwd=ROOT,check=True,capture_output=True)
            env={**os.environ,'KB_WORK_DATA_ROOT':str(root),'KB_SITE_PROFILE':'work',
                'KB_WORK_HUB_DB':str(root/'content/work-hub/work.sqlite3'),
                'KB_WORK_HUB_MEDIA':str(root/'content/work-hub/media'),
                'KB_FILE_HUB_LIBRARY':str(root/'library'),'KB_FILE_HUB_DATA':str(root/'content/file-hub'),'PYTHONPATH':str(ROOT/'tools')}
            subprocess.run([sys.executable,'tools/work_demo.py','--root',str(root),'--confirm-synthetic-demo'],cwd=ROOT,env=env,check=True,capture_output=True)
            with socket.socket() as sock:
                sock.bind(('127.0.0.1',0));port=sock.getsockname()[1]
            base=f'http://127.0.0.1:{port}'
            with tempfile.TemporaryFile() as log:
                server=subprocess.Popen(['bash','start.sh',str(port),'--foreground','--no-restart','--no-browser'],cwd=ROOT,env=env,stdout=log,stderr=log)
                try:
                    for _ in range(80):
                        if server.poll() is not None:
                            log.seek(0);self.fail(log.read().decode(errors='replace')[-1800:])
                        try:
                            with urlopen(base+'/api/work-hub?view=tree',timeout=2) as response:
                                if json.load(response)['data']['nodes']:break
                        except OSError:pass
                        time.sleep(.2)
                    else:self.fail('Isolated server did not start')
                    proc=subprocess.run(['node','tests/work_materials_v50.browser.cjs'],cwd=ROOT,env={**env,'KB_WORK_BASE_URL':base},capture_output=True,text=True,timeout=100)
                    print(proc.stdout);self.assertEqual(proc.returncode,0,proc.stderr)
                finally:
                    server.terminate()
                    try:server.wait(timeout=5)
                    except subprocess.TimeoutExpired:server.kill();server.wait()
