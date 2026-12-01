"""V5 tests use isolated temporary Work and File Hub roots only."""
import sys
import tempfile
from pathlib import Path
from unittest.mock import patch
import sqlite3

sys.path.insert(0,str(Path(__file__).resolve().parent))
import work_v2_common as common
import file_hub as hub
import work_hub_nodes as nodes
import work_material_families as family
import work_material_uploads as uploads
import os
import time

def setUpModule(): common.module_setup()
def tearDownModule(): common.module_teardown()

class MaterialsV50(common.V2Base):
    def setUp(self):
        super().setUp()
        tmp=tempfile.TemporaryDirectory(prefix="kbw-v50-")
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        p=patch.multiple(hub,LIBRARY=root/"library",DATA=root/"hub",DB=root/"hub/catalog.sqlite3",VERSIONS=root/"hub/versions",TRASH=root/"hub/trash")
        p.start(); self.addCleanup(p.stop)
        p=patch.object(nodes,"_file_hub",return_value=hub)
        p.start(); self.addCleanup(p.stop)
        hub._init()
        hub.folder_create("Projects/Test")
        self.folder="Projects/Test"
    def put(self,name,raw,owner="init",**kwargs):
        f=hub.upload(self.folder,name,raw,**kwargs)
        nodes.material_add({"id":owner,"baseRevision":self.rev(owner),"type":"file","fileId":f["id"],"title":name},path=self.db)
        return f["id"]
    def confirm(self,node="init"):
        c=family.listing({"id":node},self.db)["candidates"][0]
        return family.change({"id":node,"operation":"confirm","confirm":True,"matchKey":c["matchKey"],
            "baseRevision":c["revision"],"fileIds":[f["fileId"] for f in c["files"]]},self.db)["families"][0]
    def test_numeric_independent_versions_and_visibility(self):
        a=self.put("Design_V1.html",b"<p>one</p>")
        b=self.put("Design_V2.9.html",b"<p>two</p>","ws")
        c=self.put("Design_V2.10.html",b"<p>three</p>","t1")
        self.assertEqual(len(family.listing({"id":"init"},self.db)["families"]),0)
        f=self.confirm()
        self.assertEqual([x["fileId"] for x in f["members"]],[c,b,a])
        self.assertEqual(family.resolve({"id":"init","family":f["id"]},self.db)["latest"]["fileId"],a)
        self.assertEqual(family.resolve({"id":"ws","family":f["id"]},self.db)["latest"]["fileId"],b)
        self.assertEqual(family.resolve({"id":"init","family":f["id"],"scope":"l1"},self.db)["latest"]["fileId"],c)
        path,_=hub.content(b);path.write_bytes(b"<p>changed</p>")
        hub.reconcile()
        self.assertEqual(hub.details(b)["revision"],2)
        self.assertEqual([x["fileId"] for x in family.listing({"id":"init"},self.db)["families"][0]["members"]],[c,b,a])
    def test_same_version_and_delete_reupload(self):
        a=self.put("Design_V1.html",b"old")
        b=self.put("Design_V2.html",b"new")
        f=self.confirm()
        c=self.put("Design_V2.0.html",b"other")
        with self.assertRaises(nodes.NodeError):self.confirm()
        hub.delete_source_and_links(b,1,confirm=True,path=self.db)
        self.assertEqual(family.resolve({"id":"init","family":f["id"]},self.db)["latest"]["fileId"],a)
        d=self.put("Design_V2.html",b"replacement")
        self.assertNotEqual(b,d)
        result=family.change({"id":"init","operation":"confirm","confirm":True,"matchKey":f["matchKey"],
            "baseRevision":f["revision"],"fileIds":[d]},self.db)
        self.assertEqual(result["families"][0]["members"][0]["fileId"],d)
        self.assertEqual((hub.TRASH/(b+".bin")).read_bytes(),b"new")
        self.assertEqual(hub.content(c)[0].read_bytes(),b"other")
    def test_upload_conflicts_reuse_and_replay(self):
        a=hub.upload(self.folder,"Sample_V1.html",b"one",operation_id="test_operation_1")
        self.assertEqual(hub.upload(self.folder,"Sample_V1.html",b"one",operation_id="test_operation_1")["id"],a["id"])
        with self.assertRaises(hub.Conflict) as e:hub.upload(self.folder,"Sample_V1.html",b"one")
        self.assertEqual(e.exception.code,"identical_content")
        self.assertEqual(hub.upload(self.folder,"Sample_V1.html",b"one",reuse=True)["id"],a["id"])
        with self.assertRaises(hub.Conflict) as e:hub.upload(self.folder,"Sample_V1.html",b"different")
        self.assertEqual(e.exception.code,"filename_exists")
        self.assertEqual(hub.content(a["id"])[0].read_bytes(),b"one")
    def test_recover_after_catalog_failure(self):
        with patch.object(hub,"_add",side_effect=sqlite3.OperationalError("injected")):
            with self.assertRaises(sqlite3.OperationalError):hub.upload(self.folder,"Recover_V1.txt",b"payload",operation_id="test_recovery_1")
        self.assertEqual((hub.LIBRARY/self.folder/"Recover_V1.txt").read_bytes(),b"payload")
        hub.reconcile()
        result=hub.upload(self.folder,"Recover_V1.txt",b"payload",operation_id="test_recovery_1")
        self.assertTrue(result["replayed"])
        self.assertEqual(hub.content(result["id"])[0].read_bytes(),b"payload")
        self.assertEqual(len(hub.listing()["files"]),1)
    def test_association_outbox_recovery_and_replay(self):
        op="associated_upload_1"
        uploads.begin("ws",self.folder,"Outbox_V2.html",b"outbox",op,self.db)
        f=hub.upload(self.folder,"Outbox_V2.html",b"outbox",operation_id=op)
        with patch.object(nodes,"add_material_tx",side_effect=sqlite3.OperationalError("injected")):
            with self.assertRaises(sqlite3.OperationalError):uploads.finish(op,f["id"],self.db)
        uploads.recover(self.db)
        result=uploads.finish(op,f["id"],self.db)
        self.assertTrue(result["replayed"])
        self.assertEqual(len([m for m in nodes.materials_view("ws",self.db)["items"] if m["fileId"]==f["id"]]),1)
        with self.assertRaises(hub.Conflict):uploads.begin("init",self.folder,"Outbox_V2.html",b"outbox",op,self.db)
    def test_interrupted_delete_rolls_back_original(self):
        fid=self.put("Delete_V1.html",b"recover me")
        src,_=hub.content(fid)
        with hub._db() as con:
            row=hub._file(fid,con)
            con.execute("INSERT INTO file_delete_operations VALUES(?,?,?,?,?,?,?)",("delete_test",fid,row["path"],row["sha"],1,"intent",time.time()))
        os.replace(src,hub.TRASH/(fid+".bin"))
        hub.reconcile()
        self.assertEqual(src.read_bytes(),b"recover me")
        self.assertFalse((hub.TRASH/(fid+".bin")).exists())
        self.assertFalse(hub.details(fid)["deleted"])
    def test_legacy_trash_releases_path(self):
        a=hub.upload(self.folder,"Same.txt",b"old")["id"]
        hub.lifecycle(a,1,"trash")
        b=hub.upload(self.folder,"Same.txt",b"new")["id"]
        self.assertNotEqual(a,b)
        self.assertEqual((hub.TRASH/(a+".bin")).read_bytes(),b"old")
        with self.assertRaises(hub.Conflict):hub.lifecycle(a,2,"restore")
        self.assertEqual(hub.content(b)[0].read_bytes(),b"new")
    def test_family_delete_preflight_and_atomic_commit(self):
        a=self.put("Design_V1.html",b"old")
        b=self.put("Design_V2.html",b"new")
        f=self.confirm()
        base={"id":"init","familyId":f["id"],"baseRevision":f["revision"]}
        hub.pin_revision_link(b,1)
        with self.assertRaises(nodes.NodeError):family.change(dict(base,operation="delete-impact"),self.db)
        self.assertTrue(hub.content(a)[0].is_file())
        hub.pin_revision_link(b,1,False)
        impact=family.change(dict(base,operation="delete-impact"),self.db)
        args=dict(base,operation="delete-family",confirm=True,impactToken=impact["impactToken"],files=[{"id":x["id"],"revision":x["revision"]} for x in impact["files"]])
        self.assertEqual(len(impact["files"]),2)
        original=hub._delete_source_tx
        def fail_second(con,fid,*rest,**kwargs):
            if fid==b and not kwargs.get("preflight"):raise sqlite3.OperationalError("injected group failure")
            return original(con,fid,*rest,**kwargs)
        with patch.object(hub,"_delete_source_tx",side_effect=fail_second):
            with self.assertRaises(sqlite3.OperationalError):family.change(args,self.db)
        self.assertEqual(hub.content(a)[0].read_bytes(),b"old")
        self.assertEqual(hub.content(b)[0].read_bytes(),b"new")
        self.assertEqual(len(nodes.materials_v3_view("init",self.db)["items"]),2)
        result=family.change(args,self.db)
        self.assertEqual(len(result["deleted"]),2)
        self.assertEqual((hub.TRASH/(a+".bin")).read_bytes(),b"old")
        self.assertEqual((hub.TRASH/(b+".bin")).read_bytes(),b"new")
        self.assertFalse(nodes.materials_v3_view("init",self.db)["items"])
    def test_explicit_copy_links_keeps_original_and_metadata(self):
        a=self.put("Design_V1.html",b"old","ws")
        b=self.put("Design_V2.html",b"new")
        old=next(m for m in nodes.materials_view("ws",self.db)["items"] if m["fileId"]==a)
        nodes.material_meta({"id":"ws","baseRevision":self.rev("ws"),"refKind":"material","refId":old["id"],"purpose":"plan","description":"synthetic"},self.db)
        f=self.confirm()
        hub.set_tags(a,["OldTag"])
        hub.set_tags(b,["NewTag"])
        family.change({"id":"init","operation":"copy-links","confirm":True,"familyId":f["id"],"baseRevision":f["revision"],"fileIds":[b],"sourceFileId":a,"ownerIds":["ws"],"copyMetadata":True,"copyTags":True},self.db)
        self.assertEqual(set(hub.details(b)["tags"]),{"OldTag","NewTag"})
        items=nodes.materials_v3_view("ws",self.db)["items"]
        self.assertEqual({m["fileId"] for m in items},{a,b})
        self.assertEqual(next(m for m in items if m["fileId"]==b)["description"],"synthetic")
    def test_family_pagination_and_split_merge_redirect(self):
        a=self.put("Design_V1.html",b"1")
        b=self.put("Design_V2.html",b"2")
        c=self.put("Design_V3.html",b"3")
        f=self.confirm()
        page=nodes.materials_v3_view("init",self.db,limit=1,family_paging=True)
        self.assertEqual(page["total"],3)
        self.assertEqual(page["itemCount"],1)
        self.assertEqual(len(page["items"]),3)
        self.assertFalse(page["hasMore"])
        state=family.change({"id":"init","operation":"split","confirm":True,"familyId":f["id"],"baseRevision":f["revision"],"fileIds":[c],"title":"Separate","linkPolicy":"preserve"},self.db)
        source=next(x for x in state["families"] if x["id"]==f["id"])
        target=next(x for x in state["families"] if x["id"]!=f["id"])
        self.assertEqual(family.resolve({"id":"init","family":f["id"]},self.db)["latest"]["fileId"],b)
        family.change({"id":"init","operation":"merge","confirm":True,"familyId":target["id"],"baseRevision":target["revision"],"targetFamilyId":source["id"],"targetRevision":source["revision"],"linkPolicy":"redirect"},self.db)
        self.assertEqual(family.resolve({"id":"init","family":target["id"]},self.db)["latest"]["fileId"],c)
        self.assertEqual(hub.content(a)[0].read_bytes(),b"1")
    def test_pin_exact_snapshot_and_protected_delete(self):
        fid=self.put("Evidence_V1.html",b"original")
        hub.pin_revision_link(fid,1)
        hub.content(fid)[0].write_bytes(b"edited")
        self.assertEqual(hub.content(fid,1)[0].read_bytes(),b"original")
        hub.reconcile()
        with self.assertRaises(hub.Conflict):hub.delete_source_and_links(fid,2,confirm=True,path=self.db)
        with self.assertRaises(hub.Conflict):hub.remove_version(fid,1)
        hub.pin_revision_link(fid,1,False)
        hub.delete_source_and_links(fid,2,confirm=True,path=self.db)
    def test_restore_as_independent_with_occupied_version(self):
        a=self.put("Design_V1.html",b"old")
        b=self.put("Design_V2.html",b"new")
        f=self.confirm()
        hub.delete_source_and_links(b,1,confirm=True,path=self.db)
        new=self.put("Design_V2.html",b"replacement")
        family.change({"id":"init","operation":"confirm","confirm":True,"matchKey":f["matchKey"],"baseRevision":f["revision"],"fileIds":[new]},self.db)
        with self.assertRaises(hub.Conflict):hub.restore_source(b,2,confirm=True,path=self.db)
        with self.assertRaises(hub.Conflict) as e:hub.restore_source(b,2,name="Design_old_V2.html",confirm=True,path=self.db)
        self.assertEqual(e.exception.code,"business_version_conflict")
        restored=hub.restore_source(b,2,name="Design_old_V2.html",independent=True,confirm=True,path=self.db)
        self.assertEqual(restored["id"],b)
        self.assertEqual(hub.content(b)[0].read_bytes(),b"new")
        self.assertEqual(hub.content(new)[0].read_bytes(),b"replacement")
        self.assertNotIn(b,[m["fileId"] for m in nodes.materials_view("init",self.db)["items"]])
    def test_external_atomic_replace_rename_and_ambiguous_copy(self):
        fid=self.put("Native_V1.html",b"old")
        source=hub.content(fid)[0]
        temp=source.with_name(".office-save")
        temp.write_bytes(b"new content")
        os.replace(temp,source)
        hub.reconcile()
        self.assertEqual(hub.details(fid)["revision"],2)
        self.assertEqual(hub.content(fid,1)[0].read_bytes(),b"old")
        renamed=source.with_name("Native_renamed_V1.html")
        source.rename(renamed)
        hub.reconcile()
        self.assertEqual(hub.content(fid)[0],renamed)
        hub.folder_create("Projects/Other")
        dest=hub.LIBRARY/"Projects/Other/Native_renamed_V1.html"
        renamed.rename(dest)
        hub.reconcile()
        self.assertTrue(hub.details(fid)["missing"])
        self.assertTrue(any(x["path"]=="Projects/Other/Native_renamed_V1.html" and fid in x["candidates"] for x in hub.integrity_report()["pending"]))
        hub.resolve_pending("Projects/Other/Native_renamed_V1.html",fid)
        self.assertEqual(hub.content(fid)[0],dest)
    def test_feature_rollback_preserves_post_upgrade_files_and_links(self):
        a=self.put("Rollback_V1.html",b"before")
        b=self.put("Rollback_V2.html",b"after")
        f=self.confirm()
        with patch.dict(os.environ,{"KBW_MATERIALS_V5_FAMILIES":"0","KBW_MATERIALS_V5_GALLERY":"0"}):
            flat=nodes.materials_v3_view("init",self.db,family_paging=True)
            self.assertFalse(flat.get("familyPaging",False))
            self.assertEqual({x["fileId"] for x in flat["items"]},{a,b})
            self.assertEqual(family.resolve({"id":"init","family":f["id"]},self.db)["latest"]["fileId"],b)
            with self.assertRaises(nodes.NodeError):family.change({"id":"init","operation":"remove","confirm":True,"familyId":f["id"],"fileIds":[a],"baseRevision":f["revision"]},self.db)
            self.assertEqual(hub.content(b)[0].read_bytes(),b"after")
        self.assertEqual(nodes.materials_v3_view("init",self.db,family_paging=True)["itemCount"],1)
    def test_missing_and_exclusion_never_claimed(self):
        a=self.put("Missing_V1.html",b"one")
        hub.content(a)[0].unlink()
        with self.assertRaises(hub.Conflict) as e:hub.upload(self.folder,"Missing_V1.html",b"replacement")
        self.assertEqual(e.exception.code,"source_missing")
        b=self.put("Other_V1.html",b"one")
        c=self.put("Other_V2.html",b"two")
        family.change({"id":"init","operation":"exclude","confirm":True,"fileIds":[c]},self.db)
        self.assertFalse(family.listing({"id":"init"},self.db)["candidates"])
