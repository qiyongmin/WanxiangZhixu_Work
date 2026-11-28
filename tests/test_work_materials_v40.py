"""V4 resource tests using isolated Work and File Hub storage."""
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0,str(Path(__file__).resolve().parent))
import work_v2_common as common
import file_hub as hub
import work_materials_v40 as v
import work_resource_packages as pkg
import work_hub_nodes as nodes
import work_hub_api as api

def setUpModule():common.module_setup()
def tearDownModule():common.module_teardown()

class MaterialsV40(common.V2Base):
    def setUp(self):
        super().setUp()
        temp=tempfile.TemporaryDirectory(prefix='kbw-v40-hub-')
        self.addCleanup(temp.cleanup)
        root=Path(temp.name);data=root/'hub'
        p=patch.multiple(hub,LIBRARY=root/'library',DATA=data,DB=data/'catalog.sqlite3',VERSIONS=data/'versions',TRASH=data/'trash')
        p.start();self.addCleanup(p.stop)
        p=patch.object(nodes,'_file_hub',return_value=hub);p.start();self.addCleanup(p.stop)
        hub._init()
        hub.folder_create('Projects/Synthetic')
        self.fid=self.add_file('index.html',b'<h1>Original</h1><script>window.secret="hidden"</script>')
        self.css=self.add_file('style.css',b'h1 { color: red }')
        self.js=self.add_file('app.js',b'document.body.dataset.ready="yes";')
        self.assertTrue(v.migrate(self.db)['ready'])
        self.rid=v.register({'id':'ws','fileId':self.fid},self.db)['id']
        self.payload={'id':'ws','resource':self.rid}
    def add_file(self,name,raw,owner='ws'):
        fid=hub.upload('Projects/Synthetic',name,raw)['id']
        hub.link(fid,'workstream' if owner=='ws' else 'campaign',owner,'reference')
        return fid
    def detail(self,**params):return v.detail({**self.payload,**params},self.db)
    def draft(self,source):
        d=self.detail()
        old=d['draft']
        return v.save_draft({**self.payload,'baseRevision':old['base_revision'] if old else d['fileRevision'],'baseSha':old['base_sha'] if old else d['sha'],'draftRevision':old['revision'] if old else 0,'source':source},self.db)
    def test_registry_scope_and_idempotence(self):
        self.assertEqual(v.register({'id':'ws','fileId':self.fid},self.db)['id'],self.rid)
        self.assertEqual(len(v.listing({'id':'ws'},self.db)['items']),1)
        self.assertEqual(v.listing({'id':'t1'},self.db)['items'][0]['id'],self.rid)
        self.assertFalse(v.detail({'id':'t1','resource':self.rid},self.db)['editable'])
        self.assert_rejected(lambda:v.detail({'id':'camp','resource':self.rid},self.db),status=403,code='resource_scope')
        self.assert_rejected(lambda:v.register({'id':'t1','fileId':self.fid},self.db),status=403,code='resource_read_only')
        before=common.full_digest(self.db);v.migrate(self.db);self.assertEqual(common.full_digest(self.db),before)
    def test_draft_publish_pin_and_search(self):
        self.assertIn('Original',self.detail()['knowledge']['text'])
        self.assertNotIn('secret',self.detail()['knowledge']['text'])
        v.pin({**self.payload,'revision':1},self.db)
        saved=self.draft('<h1>Revised delivery</h1>')
        self.assertIn(b'Original',hub.content(self.fid)[0].read_bytes())
        out=v.publish({**self.payload,**saved},self.db)
        self.assertEqual(out['fileRevision'],2)
        self.assertEqual(hub.content(self.fid)[0].read_bytes(),b'<h1>Revised delivery</h1>')
        self.assertIn('Original',self.detail(revision=1)['source'])
        self.assertEqual(len(v.search({'ids':'ws,t1','q':'delivery'},self.db)['items']),1)
        with self.assertRaises(hub.Conflict):hub.remove_version(self.fid,1)
        with self.assertRaises(hub.Conflict):hub.lock_version(self.fid,1,False)
        with self.assertRaises(hub.Conflict):hub.lifecycle(self.fid,2,'trash',confirm=True)
    def test_concurrent_external_edit_retains_draft(self):
        saved=self.draft('<h1>Draft</h1>')
        hub.edit(self.fid,1,'<h1>External</h1>')
        with self.assertRaises(nodes.NodeError) as err:v.publish({**self.payload,**saved},self.db)
        self.assertEqual(err.exception.status,409)
        self.assertEqual(self.detail()['draft']['source'],'<h1>Draft</h1>')
        self.assertIn(b'External',hub.content(self.fid)[0].read_bytes())
    def test_package_complete_release_and_scope(self):
        old=hub.content(self.fid)[0].read_bytes()
        self.assertEqual(pkg.capture({**self.payload,'fileIds':[self.fid,self.css,self.js],'baseRevision':0},self.db)['packageRevision'],1)
        self.assertEqual(len(pkg.view(self.payload,self.db)['manifest']['files']),3)
        r=pkg.save({**self.payload,'baseRevision':1,'draftRevision':0,'edits':{'index.html':'<h1>Second</h1>','style.css':'h1 {color:blue}'}},self.db)
        self.assertEqual(pkg.publish({**self.payload,**r},self.db)['packageRevision'],2)
        historical=pkg.view({**self.payload,'packageRevision':1},self.db)
        self.assertIn('Original',next(x['content'] for x in historical['manifest']['files'] if x['path']=='index.html'))
        self.assertEqual(hub.content(self.fid)[0].read_bytes(),old)
        self.assertEqual(hub.content(self.css)[0].read_bytes(),b'h1 { color: red }')
        self.assert_rejected(lambda:pkg.save({**self.payload,'baseRevision':2,'draftRevision':0,'edits':{'../secret':'x'}},self.db))
        foreign=self.add_file('unrelated.json',b'{}',owner='camp')
        self.assert_rejected(lambda:pkg.capture({**self.payload,'fileIds':[self.fid,foreign],'baseRevision':2},self.db),status=403,code='resource_scope')
    def test_large_html_reader_and_index(self):
        fid=self.add_file('large.html',b'<h1>Large report</h1>'+b'x'*1000000)
        rid=v.register({'id':'ws','fileId':fid},self.db)['id']
        d=v.detail({'id':'ws','resource':rid},self.db)
        self.assertEqual(d['sourceStatus'],'too_large')
        self.assertFalse(d['editable'])
        self.assertEqual(d['knowledge']['status'],'partial')
        self.assertIn('Large report',d['knowledge']['text'])
        self.assertTrue(common.query(self.db,'SELECT * FROM work_material_resource_index WHERE resource_id=?',rid))
        v.pin({'id':'ws','resource':rid,'revision':1},self.db)
        self.assertEqual(hub.content(fid,1)[0].stat().st_size,1000021)
    def test_note_picker_and_explicit_rebase(self):
        options=v.note_options({'id':'t1'},self.db)['items']
        self.assertTrue(any(x['id']==self.rid for x in options))
        self.assertEqual(v.note_options({'id':'camp'},self.db)['items'],[])
        saved=self.draft('<h1>Draft</h1>')
        hub.edit(self.fid,1,'<h1>External</h1>')
        current=self.detail()
        r=v.rebase_draft({**self.payload,'draftRevision':saved['draftRevision'],'fileRevision':2,'fileSha':current['sha'],'source':'<h1>Merged</h1>'},self.db)
        self.assertEqual(v.publish({**self.payload,'draftRevision':r['draftRevision']},self.db)['fileRevision'],3)
        self.assertEqual(self.detail(revision=2)['source'],'<h1>External</h1>')
        self.assertTrue(common.query(self.db,'SELECT * FROM work_material_resource_draft_history WHERE resource_id=?',self.rid))
    def test_api_dispatch_and_archive_preserves_file(self):
        status,body=api.handle('GET','/api/work-hub',{'view':['materials-v40-detail'],'id':['ws'],'resource':[self.rid]},None,{'path':self.db})
        self.assertEqual(status,200,body)
        v.metadata({**self.payload,'baseRevision':1,'archived':True},self.db)
        self.assertFalse(self.detail()['editable'])
        self.assertTrue(hub.content(self.fid)[0].exists())
        v.metadata({**self.payload,'baseRevision':2,'archived':False},self.db)
        self.assertTrue(self.detail()['editable'])
