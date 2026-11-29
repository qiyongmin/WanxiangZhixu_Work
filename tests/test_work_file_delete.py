"""Canonical deletion and stale associations: isolated test databases only."""
from pathlib import Path
import tempfile
import sys
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parent))
import work_v2_common as common
import file_hub as hub
import work_hub_nodes as nodes
import work_hub_store as store

def setUpModule(): common.module_setup()
def tearDownModule(): common.module_teardown()

class FileDeletion(common.V2Base):
    def setUp(self):
        super().setUp()
        tmp=tempfile.TemporaryDirectory(prefix="kbw-file-delete-")
        self.addCleanup(tmp.cleanup)
        root=Path(tmp.name)
        p=patch.multiple(hub,LIBRARY=root/"library",DATA=root/"hub",DB=root/"hub/catalog.sqlite3",VERSIONS=root/"hub/versions",TRASH=root/"hub/trash")
        p.start(); self.addCleanup(p.stop)
        p=patch.object(nodes,"_file_hub",return_value=hub)
        p.start(); self.addCleanup(p.stop)
        hub._init()
        hub.folder_create("Projects/Test")
        self.fid=hub.upload("Projects/Test","sample.txt",b"fictional")["id"]
        self.source=hub.content(self.fid)[0]
        self.mids=[]
        for owner in ("init","ws"):
            material=nodes.material_add({"id":owner,"baseRevision":self.rev(owner),"type":"file","fileId":self.fid,"title":"Sample"},path=self.db)["material"]
            self.mids.append(material["id"])
        hub.link(self.fid,"task","t1","reference")

    def remove(self, missing=False, revision=1, confirm=True):
        return hub.delete_source_and_links(self.fid,revision,missing_only=missing,confirm=confirm,path=self.db)

    def assert_clean(self):
        self.assertFalse(hub.listing()["files"])
        self.assertFalse(hub.linked_context("task","t1"))
        for mid in self.mids:
            self.assertIsNotNone(store.get_record(mid,path=self.db)["deleted_at"])
        for owner in ("init","ws","t1"):
            view=nodes.materials_v3_view(owner,path=self.db)
            self.assertFalse(any(item.get("fileId")==self.fid for key in ("items","inherited","fileHubRefs","inheritedFileHubRefs") for item in view[key]))

    def test_delete_source_all_levels_and_reuse_name(self):
        result=self.remove()
        self.assertTrue(result["sourceMovedToTrash"])
        self.assertEqual(result["removedMaterials"],2)
        self.assertEqual(result["removedLinks"],1)
        self.assertFalse(self.source.exists())
        self.assertEqual((hub.TRASH/(self.fid+".bin")).read_bytes(),b"fictional")
        self.assert_clean()
        self.assertEqual(hub.listing(deleted=True)["files"][0]["path"],"Projects/Test/sample.txt")
        new=hub.upload("Projects/Test","sample.txt",b"new file")["id"]
        self.assertNotEqual(new,self.fid)

    def test_missing_cleanup_only(self):
        self.source.unlink()
        self.assertTrue(hub.details(self.fid)["missing"])
        view=nodes.materials_v3_view("t1",path=self.db)
        self.assertTrue(any(x.get("fileId")==self.fid and x.get("missing") for key in ("items","inherited","fileHubRefs","inheritedFileHubRefs") for x in view[key]))
        result=self.remove(missing=True)
        self.assertFalse(result["sourceMovedToTrash"])
        self.assert_clean()
        self.assertFalse(hub.listing(deleted=True)["files"])

    def test_refuses_stale_and_wrong_action(self):
        for args in ({"revision":2},{"confirm":False},{"missing":True}):
            with self.assertRaises(hub.Conflict): self.remove(**args)
        self.assertTrue(self.source.is_file())
        self.source.unlink()
        with self.assertRaises(hub.Conflict): self.remove()
        self.assertIsNone(store.get_record(self.mids[0],path=self.db)["deleted_at"])

    def test_notes_protection_no_partial_delete(self):
        hub.link(self.fid,"note-page","np_example","page-attachment")
        with self.assertRaises(hub.Conflict): self.remove()
        self.assertTrue(self.source.is_file())
        self.assertIsNone(store.get_record(self.mids[0],path=self.db)["deleted_at"])
        self.assertTrue(hub.linked_context("task","t1"))

    def test_missing_catalog_entry_cleanup(self):
        with hub._db() as con: con.execute("DELETE FROM files WHERE id=?",(self.fid,))
        self.source.unlink()
        self.remove(missing=True,revision=None)
        self.assert_clean()
