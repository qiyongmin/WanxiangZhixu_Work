"""V3 additive resource metadata, trash and export tests, isolated from live data."""
import io
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"tools"))
import work_resources as store
import work_skill_studio as studio
import work_resource_api as api

class StudioTests(unittest.TestCase):
    def setUp(self):
        tmp=tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        p=patch.object(store,"root",return_value=Path(tmp.name)/"resources")
        p.start()
        self.addCleanup(p.stop)
        p=patch.object(studio.project_skills,"registry",return_value={"skills":[{"id":"work.sample"}]})
        p.start()
        self.addCleanup(p.stop)
    def create(self,source=None):
        return store.create_draft({"name":"Example","type":"skill","source":source or {},
          "files":{"SKILL.md":"---\nname: example\ndescription: Example\n---\n# Sample","references/a.md":"Guide"}})
    def test_origins_and_private_notes(self):
        a=self.create({"type":"created"})
        b=self.create({"type":"url","uri":"https://example.invalid/repo"})
        self.assertEqual(studio.catalog()[a["id"]]["origin"],"mine")
        self.assertEqual(studio.catalog()[b["id"]]["origin"],"external")
        self.assertEqual(studio.catalog()["project:work.sample"]["origin"],"unknown")
        note=studio.save_metadata({"skillId":a["id"],"baseRevision":0,"comments":"Private note","origin":"external"})
        self.assertEqual(note["revision"],1)
        self.assertEqual(studio.catalog()[a["id"]]["comments"],"Private note")
        self.assertNotIn("Private note",str(store.detail(a["id"])))
        with self.assertRaises(store.ResourceError):
            studio.save_metadata({"skillId":a["id"],"baseRevision":0,"comments":"stale"})
    def test_catalog_author_and_source_owner_are_read_only(self):
        a=self.create({"type":"url","uri":"https://github.com/example/repo/tree/main/skill","author":"Example Author"})
        b=self.create({"type":"github","repository":"another/skills"})
        c=self.create({"type":"created"})
        meta=studio.catalog()
        self.assertEqual(meta[a["id"]]["author"],"Example Author")
        self.assertEqual(meta[a["id"]]["sourceOwner"],"example")
        self.assertEqual(meta[b["id"]]["sourceOwner"],"another")
        self.assertNotIn("author",meta[c["id"]])
        self.assertNotIn("sourceOwner",meta["project:work.sample"])
        self.assertEqual(meta[a["id"]]["revision"],0)
    def test_links_scope_and_validation(self):
        key=self.create()["id"]
        data={"action":"useful-link-create","module":"skills","title":"Docs","url":"https://example.invalid/guide"}
        link=studio.link_change(data)
        studio.link_change({**data,"skillId":key})
        studio.link_change({**data,"module":"mcp"})
        self.assertEqual(len(studio.links("skills")),1)
        self.assertEqual(len(studio.links("skills",key)),1)
        self.assertEqual(len(studio.links("mcp")),1)
        self.assertEqual(studio.links("prompts"),[])
        with self.assertRaises(store.ResourceError):
            studio.link_change({**data,"url":"javascript:alert(1)"})
        with self.assertRaises(store.ResourceError):
            studio.link_change({**data,"module":"agents","skillId":key})
        with self.assertRaises(store.ResourceError):
            studio.link_change({**data,"action":"useful-link-delete","module":"mcp","id":link["id"],"baseRevision":1})
        studio.link_change({**data,"action":"useful-link-delete","id":link["id"],"baseRevision":1})
        self.assertEqual(studio.links("skills"),[])
    def test_trash_hides_and_restores_exact_content(self):
        a=self.create()
        version=store.snapshot(a["id"],{"baseRevision":1})
        before=store.version_detail(version["versionId"])
        plan=studio.trash_preview(a["id"])
        studio.trash_change({"action":"skill-trash","skillId":a["id"],"baseRevision":plan["revision"]})
        self.assertEqual(store.list_resources(),[])
        self.assertEqual(store.reviews(),[])
        with self.assertRaises(store.ResourceError):
            store.version_detail(version["versionId"])
        with self.assertRaises(store.ResourceError):
            store.detail(a["id"])
        trashed=studio.trash_list()[0]
        studio.trash_change({"action":"skill-trash-restore","skillId":a["id"],"baseRevision":trashed["revision"]})
        self.assertEqual(before,store.version_detail(version["versionId"]))
    def test_standard_export_excludes_private_notes(self):
        a=self.create()
        studio.save_metadata({"skillId":a["id"],"baseRevision":0,"comments":"Private note"})
        version=store.snapshot(a["id"],{"baseRevision":1})
        payload,name=studio.export_standard(version["versionId"])
        self.assertEqual(name,"example-v1.zip")
        with zipfile.ZipFile(io.BytesIO(payload)) as z:
            self.assertEqual(sorted(z.namelist()),["example/SKILL.md","example/references/a.md"])
            self.assertNotIn(b"Private note",z.read("example/SKILL.md"))
    def test_empty_directory_and_custom_version_export(self):
        a=self.create()
        store.update_draft(a["id"],{"baseRevision":1,"directories":["references","empty/nested"]})
        v=store.snapshot(a["id"],{"baseRevision":2,"label":"2.1.0"})
        payload,name=studio.export_standard(v["versionId"])
        self.assertEqual(name,"example-v2.1.0.zip")
        with zipfile.ZipFile(io.BytesIO(payload)) as z:
            self.assertIn("example/empty/nested/",z.namelist())
    def test_upstream_selective_merge_preserves_version(self):
        import json
        import work_skill_upstream as upstream
        files={"SKILL.md":"---\nname: example\ndescription: Example\n---\n# Sample","references/a.md":"one\ntwo\nthree\n"}
        a=store.create_draft({"name":"Example","type":"skill","files":files,
          "source":{"type":"url","uri":"https://github.com/example/demo","sourceDigest":upstream.fingerprint(files)}})
        v=store.snapshot(a["id"],{"baseRevision":1})
        original=store.version_detail(v["versionId"])
        remote={**files,"references/a.md":"one\ntwo\nchanged\n","new.md":"New"}
        with patch.object(upstream.importer,"_download",return_value=json.dumps({"sha":"a"*40}).encode()),patch.object(upstream.importer,"preview",return_value={"files":remote}):
            candidate=upstream.check({"resourceId":a["id"]})
        self.assertEqual(candidate["comparison"],"three_way")
        merged=upstream.merge({"resourceId":a["id"],"candidateId":candidate["candidateId"],"paths":["references/a.md"]})
        self.assertEqual(merged["draft"]["files"]["references/a.md"],remote["references/a.md"])
        self.assertNotIn("new.md",merged["draft"]["files"])
        self.assertEqual(store.version_detail(v["versionId"]),original)
        with self.assertRaises(store.ResourceError):
            upstream.merge({"resourceId":a["id"],"candidateId":candidate["candidateId"],"paths":["new.md"]})
    def test_purge_requires_exact_confirmation(self):
        a=self.create()
        plan=studio.trash_preview(a["id"])
        studio.trash_change({"action":"skill-trash","skillId":a["id"],"baseRevision":plan["revision"]})
        trashed=studio.trash_list()[0]
        body={"skillId":a["id"],"baseRevision":trashed["revision"]}
        with self.assertRaises(store.ResourceError):
            studio.purge({**body,"confirmation":"wrong"})
        self.assertTrue(studio.purge({**body,"confirmation":"Example"})["purged"])
        self.assertEqual(studio.trash_list(),[])
    def test_removed_draft_paths_are_recoverable(self):
        a=self.create()
        store.update_draft(a["id"],{"baseRevision":1,"files":{"SKILL.md":a["draft"]["files"]["SKILL.md"]},"directories":[]})
        history=studio.file_recovery(a["id"])
        self.assertEqual(len(history),1)
        self.assertEqual(history[0]["paths"],["references/a.md"])
        self.assertEqual(studio.recovery_entry(a["id"],history[0]["id"])["files"],{"references/a.md":"Guide"})
        other=self.create()
        with self.assertRaises(store.ResourceError):
            studio.recovery_entry(other["id"],history[0]["id"])
    def test_interactive_preview_no_host_network(self):
        import threading
        from http.server import BaseHTTPRequestHandler,ThreadingHTTPServer
        import work_skill_interactive as preview
        if not preview.capability():self.skipTest("Isolated browser runtime not installed")
        hits=[]
        class Canary(BaseHTTPRequestHandler):
            def do_GET(self):
                hits.append(self.path);self.send_response(200);self.end_headers()
            def log_message(self,*args):pass
        server=ThreadingHTTPServer(("127.0.0.1",0),Canary)
        worker=threading.Thread(target=server.serve_forever,daemon=True);worker.start()
        self.addCleanup(server.server_close);self.addCleanup(server.shutdown)
        url="http://127.0.0.1:"+str(server.server_port)+"/synthetic"
        html='<button style="position:fixed;left:0;top:0;width:180px;height:80px" onclick="this.textContent=\'Changed\';fetch(\''+url+'\').catch(()=>{})">Run</button>'
        body={"confirmation":"Run HTML in isolated preview","entry":"demo.html","files":{"SKILL.md":"---\nname: example\ndescription: Demo\n---\n# Demo","demo.html":html},"width":480,"height":320}
        first=preview.render(body)
        second=preview.render({**body,"events":[{"type":"click","x":60,"y":30}]})
        self.assertTrue(first["isolated"] and second["isolated"])
        self.assertNotEqual(first["png"],second["png"])
        self.assertEqual(hits,[])
    def test_api_link_and_metadata(self):
        a=self.create({"type":"created"})
        meta=api.handle("GET",{"view":["skill-studio-catalog"]})
        self.assertEqual(meta[a["id"]]["origin"],"mine")
        result=api.handle("POST",{},{"action":"skill-metadata-save","skillId":a["id"],"baseRevision":0,"comments":"Note"})
        self.assertEqual(result["comments"],"Note")
