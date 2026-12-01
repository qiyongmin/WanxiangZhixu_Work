"""Isolated V3.6 migration, CAS, references, lifecycle and purge regression."""
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parent))
import work_v2_common as common
import work_notebook as nb
import work_notebook_v34 as v34
import work_notebook_v35 as v35
import work_notebook_v36 as v36
import work_notebook_purge as purge

def setUpModule(): common.module_setup()
def tearDownModule(): common.module_teardown()

class NotesV36(common.V2Base):
    def init(self):
        nb.migrate(path=self.db);v34.migrate(path=self.db);v35.migrate(path=self.db)
    def journal(self,owner='ws'):
        return next(x['id'] for x in v34.sections_view({'id':owner},self.db)['sections'] if x['role']=='journal')
    def page(self,owner='ws',journal=False,title='Reference'):
        return nb.page_action({'action':'notebook-page-create','id':owner,'sectionId':self.journal(owner) if journal else None,'title':title,'html':'<p>Preserve original</p>'},self.db)['page']
    def new(self,refs=(),owner='ws'):
        p=v36.draft_create({'id':owner},self.db)['page']
        body={'pageId':p['id'],'bodyBaseRevision':p['revision'],'title':'Unified event','kind':'meeting','eventDate':'2026-11-25','json':{'type':'doc','content':[{'type':'paragraph','content':[{'type':'text','text':'Unique event body'}]}]},'referencePageIds':list(refs),'relatedTaskIds':['t1']}
        return p,body
    def save(self,body):return v36.event_save(body,self.db)['event']
    def change(self,e,**updates):
        return {'eventId':e['id'],'baseRevision':e['revision'],'bodyBaseRevision':e['body']['revision'],'title':e['title'],'kind':e['kind'],'eventDate':e['event_date'],'eventTime':e['event_time'],'timezone':e['timezone'],**updates}
    def test_default_general_backfill_and_new_node(self):
        self.init()
        existing=self.page(title='Existing General content')
        before=v34.sections_view({'id':'ws'},self.db)['sections']
        general=next(s for s in before if s['role']=='general')
        v36.migrate(self.db)
        for owner in ('init','ws','t1'):
            sections=v34.sections_view({'id':owner},self.db)['sections']
            self.assertEqual(sections[0]['role'],'journal')
            self.assertEqual(sum(s['role']=='general' for s in sections),1)
        self.assertEqual(next(s for s in v34.sections_view({'id':'ws'},self.db)['sections'] if s['role']=='general')['id'],general['id'])
        self.assertEqual(nb.page_view({'id':'ws','page':existing['id']},self.db)['html'],existing['html'])
        custom=self.create_task(parent='ws',title='New node')
        self.assertEqual([s['role'] for s in v34.sections_view({'id':custom['id']},self.db)['sections']],['journal','general'])
        v36.migrate(self.db)
        self.assertEqual(sum(s['role']=='general' for s in v34.sections_view({'id':'ws'},self.db)['sections']),1)
    def test_migration_preserves_existing_rows_and_ambiguity(self):
        self.init();p=self.page(journal=True);other=self.page(title='Ordinary')
        e=nb.event_action({'action':'notebook-event-create','id':'ws','title':'Historic','kind':'meeting','eventDate':'2026-10-01','html':'<p>Original event summary</p>','pageIds':[p['id']]},self.db)['event']
        e2=nb.event_action({'action':'notebook-event-create','id':'ws','title':'Independent','kind':'decision','eventDate':'2026-10-02','pageIds':[other['id']]},self.db)['event']
        before={t:[tuple(r) for r in common.query(self.db,'SELECT * FROM '+t)] for t in ['work_note_pages','work_note_events','work_note_page_revisions','work_note_event_revisions','work_note_event_pages']}
        self.assertTrue(v36.migrate(self.db)['ready'])
        for table,rows in before.items():
            after=[tuple(r) for r in common.query(self.db,'SELECT * FROM '+table)]
            self.assertTrue(all(row in after for row in rows),table)
        a=v36.event_view({'id':'init','page':p['id']},self.db)
        self.assertEqual(a['id'],e['id']);self.assertEqual(a['body']['html'],p['html']);self.assertIn('Original event summary',a['legacySummary'])
        self.assertEqual(a['pageIds'],[])
        self.assertEqual(v36.event_view({'id':'ws','event':e2['id']},self.db)['pageIds'],[other['id']])
        self.assertEqual(v36.timeline({'id':'init'},self.db)['total'],2)
        self.assertEqual(v36.migrate(self.db),{'ready':True,'reused':0,'newBodies':0,'newEvents':0})
    def test_hierarchical_timeline_scopes(self):
        self.init();v36.migrate(self.db)
        direct=self.create_task(parent='init',title='Direct task')['id']
        saved={}
        for owner in ('init','ws','t1','t2','t3',direct):
            _,body=self.new(owner=owner);body['title']='Event '+owner
            saved[owner]=self.save(body)
        def owners(owner,scope,**params):
            return {x['eventOwnerId'] for x in v36.timeline({'id':owner,'scope':scope,**params},self.db)['items']}
        self.assertEqual(owners('init','current'),{'init'})
        self.assertEqual(owners('init','workstreams'),{'init','ws'})
        self.assertEqual(owners('init','descendants'),set(saved))
        self.assertEqual(owners('ws','current'),{'ws'})
        self.assertEqual(owners('ws','descendants'),{'ws','t1','t2','t3'})
        self.assertEqual(owners('t1','current'),{'t1'})
        self.assertEqual(owners('ws','descendants',source=direct),set())
        self.assertEqual(v36.timeline({'id':'init','scope':'descendants','limit':1},self.db)['total'],6)
        self.assert_rejected(lambda:v36.timeline({'id':'t1','scope':'descendants'},self.db),code='notebook_timeline_scope')
        e=saved['t1'];v36.event_lifecycle({'action':'notebook-v36-event-archive',**self.change(e)},self.db)
        self.assertEqual(owners('ws','descendants',archived='1'),{'t1'})
        self.assertEqual(owners('init','workstreams',archived='1'),set())
    def test_status_changes_are_real_owned_events(self):
        import work_hub_nodes as nodes
        import work_hub_store as store
        self.init();v36.migrate(self.db)
        nodes.node_update({'id':'t1','baseRevision':self.rev('t1'),'changes':{'status':'In Progress'}},self.db)
        nodes.node_update({'id':'t1','baseRevision':self.rev('t1'),'changes':{'status':'In Progress'}},self.db)
        nodes.node_update({'id':'ws','baseRevision':self.rev('ws'),'changes':{'status':'Blocked'}},self.db)
        items=v36.timeline({'id':'t1','scope':'current','tag':'tasks'},self.db)['items']
        self.assertEqual(len(items),1)
        self.assertEqual(items[0]['statusChange']['new_status'],'In Progress')
        event=v36.event_view({'id':'t1','event':items[0]['eventId']},self.db)
        self.assertEqual(event['tags'],['tasks'])
        self.assertIn('In Progress',event['body']['html'])
        self.assertEqual(event['taskIds'],['t1'])
        self.assertEqual(v36.timeline({'id':'init','scope':'workstreams','tag':'tasks'},self.db)['total'],1)
        self.assertEqual(v36.timeline({'id':'init','scope':'descendants','tag':'tasks'},self.db)['total'],2)
        with store.tx(self.db) as con:
            row=con.execute('SELECT * FROM records WHERE id=?',('t1',)).fetchone()
            payload=store._serialize(row)
            payload['status']='Done'
            store._save_record_tx(con,payload,'agent','test:status')
        self.assertEqual(v36.timeline({'id':'t1','scope':'current','tag':'tasks'},self.db)['total'],2)
    def test_save_and_revision_guards_and_search(self):
        self.init();ref=self.page();foreign=self.page('camp');v36.migrate(self.db)
        p,b=self.new([ref['id']])
        self.assertEqual(v36.timeline({'id':'init'},self.db)['total'],0)
        self.assertNotIn(p['id'],[x['id'] for x in v36.reference_tree({'id':'init'},self.db)['items']])
        e=self.save(b);self.assertEqual(e['pageIds'],[ref['id']]);self.assertEqual(e['body']['documentJson'],b['json'])
        self.assertEqual(e['body']['timelineDate'],b['eventDate'])
        self.assert_rejected(lambda:self.save(self.change(e,bodyBaseRevision=1)),status=409,code='revision_conflict')
        self.assert_rejected(lambda:self.save(self.change(e,referencePageIds=[foreign['id']])),code='notebook_cross_root')
        self.assert_rejected(lambda:nb.page_action({'action':'notebook-page-archive','pageId':p['id'],'baseRevision':e['body']['revision']},self.db),status=409,code='notebook_v36_owned_body')
        e2=self.save(self.change(e,title='Updated',eventDate='2026-11-26',referencePageIds=[]))
        self.assertEqual(e2['body']['title'],'Updated');self.assertEqual(e2['body']['timelineDate'],'2026-11-26');self.assertEqual(e2['pageIds'],[])
        self.assertEqual(nb.page_view({'id':'ws','page':ref['id']},self.db)['html'],ref['html'])
        hits=v35.search({'id':'init','q':'Unique event body'},self.db)['items']
        self.assertTrue(any(x.get('eventId')==e['id'] for x in hits))
    def test_lifecycle_and_delete(self):
        self.init();ref=self.page();v36.migrate(self.db)
        p,b=self.new([ref['id']]);e=self.save(b)
        archive=v36.event_lifecycle({'action':'notebook-v36-event-archive',**self.change(e)},self.db)['event']
        self.assertTrue(archive['archivedAt']);self.assertTrue(archive['body']['archived_at'])
        self.assertEqual(v36.timeline({'id':'init'},self.db)['total'],0)
        restored=v36.event_lifecycle({'action':'notebook-v36-event-restore',**self.change(archive)},self.db)['event']
        self.assertFalse(restored['archivedAt'])
        preview=purge.preview({'kind':'event','id':'ws','targetId':e['id']},self.db)
        self.assertEqual(preview['pageCount'],1)
        purge.delete({'kind':'event','id':'ws','targetId':e['id'],'signature':preview['signature'],'confirm':'DELETE PERMANENTLY','confirmTitle':restored['title']},self.db)
        self.assertEqual(v36.timeline({'id':'init'},self.db)['total'],0)
        self.assertEqual(nb.page_view({'id':'ws','page':ref['id']},self.db)['html'],ref['html'])
        self.assertEqual(common.query(self.db,'PRAGMA foreign_key_check'),[])
    def test_restore_joint_revision_preserves_newer_history(self):
        self.init();v36.migrate(self.db);p,b=self.new();e=self.save(b)
        changed=self.save(self.change(e,title='Later version',eventDate='2026-11-26',json={'type':'doc','content':[{'type':'paragraph','content':[{'type':'text','text':'Later body'}]}]}))
        restored=v36.restore_revision({'eventId':e['id'],'baseRevision':changed['revision'],'bodyBaseRevision':changed['body']['revision'],'eventRevision':e['revision'],'bodyRevision':e['body']['revision']},self.db)['event']
        self.assertEqual(restored['title'],e['title']);self.assertEqual(restored['body']['documentJson'],e['body']['documentJson'])
        self.assertGreater(restored['revision'],changed['revision'])
        self.assertTrue(any('Later body' in r['html'] for r in v36.event_history({'id':'init','event':e['id']},self.db)['pages']))
        self.assert_rejected(lambda:v36.restore_revision({'eventId':e['id'],'baseRevision':changed['revision'],'bodyBaseRevision':changed['body']['revision'],'eventRevision':e['revision'],'bodyRevision':e['body']['revision']},self.db),status=409,code='revision_conflict')
    def test_cancel_and_repeat_migration(self):
        self.init();v36.migrate(self.db);p,b=self.new()
        v36.draft_discard({'pageId':p['id']},self.db)
        self.assertEqual(v36.migrate(self.db)['newEvents'],0)
        self.assertEqual(v36.timeline({'id':'init'},self.db)['total'],0)
        self.assert_rejected(lambda:self.save(b))
