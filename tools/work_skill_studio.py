"""Private, additive Skill Studio metadata. No runtime Skill writes or execution."""
from __future__ import annotations
import json
import re
from urllib.parse import urlsplit
import work_resources as store
import project_skills

ORIGINS = {"mine", "external", "unknown"}
MODULES = {"skills", "prompts", "mcp", "agents"}

def ensure(db):
    db.execute("""CREATE TABLE IF NOT EXISTS skill_studio_meta (
        skill_id TEXT PRIMARY KEY, origin TEXT NOT NULL DEFAULT 'unknown',
        comments TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 1,
        updated TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS skill_studio_links (
        id TEXT PRIMARY KEY, module TEXT NOT NULL, skill_id TEXT NOT NULL DEFAULT '',
        title TEXT NOT NULL, url TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
        position INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
        created TEXT NOT NULL, updated TEXT NOT NULL)""")

def identity(db, key):
    if not isinstance(key, str):
        raise store.ResourceError("invalid_skill_id")
    if key.startswith("project:"):
        identifier = key[len("project:"):]
        if not any(x["id"] == identifier for x in project_skills.registry()["skills"]):
            raise store.ResourceError("project_skill_not_found", 404)
        return key, "unknown"
    rid = store._id(key)
    row = db.execute("SELECT type FROM resources WHERE id=? AND id NOT IN (SELECT resource_id FROM skill_studio_trash)", (rid,)).fetchone()
    if not row or row["type"] != "skill":
        raise store.ResourceError("skill_not_found", 404)
    source = db.execute("""SELECT COALESCE(
      (SELECT source FROM drafts WHERE resource_id=?),
      (SELECT source FROM versions WHERE resource_id=? ORDER BY sequence DESC LIMIT 1),
      '{}')""", (rid, rid)).fetchone()[0]
    source = json.loads(source)
    mode = source.get("type")
    origin = "external" if mode == "url" or source.get("repository") else (
        "mine" if mode == "created" else "unknown")
    return key, origin

def metadata(db, key):
    key, inferred = identity(db, key)
    row = db.execute("SELECT * FROM skill_studio_meta WHERE skill_id=?", (key,)).fetchone()
    return dict(row) if row else {"skill_id":key,"origin":inferred,"comments":"","revision":0,"updated":""}

def catalog():
    with store._db() as db:
        ensure(db)
        keys = [r[0] for r in db.execute("SELECT id FROM resources WHERE type='skill' AND id NOT IN (SELECT resource_id FROM skill_studio_trash)")]
        keys += ["project:"+x["id"] for x in project_skills.registry()["skills"]]
        result = {key:metadata(db,key) for key in keys}
        # Derive grouping from existing provenance only, never infer an author
        # from a Skill name or local storage path.
        for key, item in result.items():
            if key.startswith("project:"):
                continue
            row = db.execute("""SELECT COALESCE(
                (SELECT source FROM drafts WHERE resource_id=?),
                (SELECT source FROM versions WHERE resource_id=? ORDER BY sequence DESC LIMIT 1),
                '{}')""",(key,key)).fetchone()
            source = json.loads(row[0])
            author = source.get("author")
            repository = source.get("repository")
            uri = source.get("uri") or source.get("url")
            owner = None
            if isinstance(repository,str) and re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+",repository):
                owner = repository.split("/")[0]
            elif isinstance(uri,str):
                try:
                    parsed = urlsplit(uri)
                    parts = parsed.path.strip("/").split("/")
                    if parsed.hostname in ("github.com","gitlab.com") and len(parts)>=2 and re.fullmatch(r"[A-Za-z0-9_.-]+",parts[0]):
                        owner = parts[0]
                except ValueError:
                    pass
            if isinstance(author,str) and author.strip():
                item["author"] = author.strip()[:160]
            if owner:
                item["sourceOwner"] = owner
            if isinstance(repository,str):
                item["repository"] = repository[:250]
        return result

def record_removed_files(db,key,before,after_files,after_dirs):
    # Capture only removed paths, in the same SQLite transaction as the save.
    # Moving a file also produces a recoverable original path. Never overwrite.
    old=before.get("files",{})
    removed={p:v for p,v in old.items() if p not in after_files}
    def complete(files,dirs):
        values=set(dirs)
        for path in [*files,*dirs]:
            pieces=path.split("/")
            values.update("/".join(pieces[:i]) for i in range(1,len(pieces)))
        return values
    directories=sorted(complete(old,before.get("directories",[]))-complete(after_files,after_dirs))
    if removed or directories:
        db.execute("INSERT INTO skill_studio_file_recovery VALUES(?,?,?,?,?)",
            (store.uid(),key,json.dumps(removed),json.dumps(directories),store.now()))

def file_recovery(key):
    with store._db() as db:
        identity(db,key)
        result=[]
        for row in db.execute("SELECT id,files,directories,created FROM skill_studio_file_recovery WHERE skill_id=? ORDER BY created DESC,id DESC",(key,)):
            result.append({"id":row["id"],"paths":list(json.loads(row["files"])),"directories":json.loads(row["directories"]),"created":row["created"]})
        return result

def recovery_entry(key,entry):
    with store._db() as db:
        identity(db,key)
        row=db.execute("SELECT * FROM skill_studio_file_recovery WHERE skill_id=? AND id=?",(key,store._id(entry))).fetchone()
        if not row:raise store.ResourceError("file_recovery_not_found",404)
        return {"files":json.loads(row["files"]),"directories":json.loads(row["directories"])}

def save_metadata(body):
    key = body.get("skillId")
    with store._db() as db:
        ensure(db)
        db.execute("BEGIN IMMEDIATE")
        current = metadata(db,key)
        if type(body.get("baseRevision")) is not int or body["baseRevision"] != current["revision"]:
            raise store.ResourceError("revision_conflict",409)
        origin = body.get("origin",current["origin"])
        comments = body.get("comments",current["comments"])
        if origin not in ORIGINS or not isinstance(comments,str) or len(comments.encode("utf-8")) > 256000:
            raise store.ResourceError("invalid_skill_metadata")
        db.execute("""INSERT INTO skill_studio_meta VALUES(?,?,?,?,?)
          ON CONFLICT(skill_id) DO UPDATE SET origin=excluded.origin,comments=excluded.comments,
          revision=excluded.revision,updated=excluded.updated""",
          (key,origin,comments,current["revision"]+1,store.now()))
        store._audit(db,"skill_metadata_saved",key,detail="Private metadata updated")
        return metadata(db,key)

def scope(db, module, key):
    if module not in MODULES or not isinstance(key,str):
        raise store.ResourceError("invalid_link_scope")
    if key:
        if module != "skills":
            raise store.ResourceError("invalid_link_scope")
        identity(db,key)
    return module,key

def links(module, key=""):
    with store._db() as db:
        ensure(db)
        scope(db,module,key)
        return [dict(row) for row in db.execute("""SELECT * FROM skill_studio_links
            WHERE module=? AND skill_id=? ORDER BY position,id""",(module,key))]

def link_change(body):
    action = body.get("action")
    module,key = body.get("module"),body.get("skillId","")
    with store._db() as db:
        ensure(db)
        db.execute("BEGIN IMMEDIATE")
        scope(db,module,key)
        if action == "useful-link-create":
            rid = store.uid()
            current = None
        else:
            rid = store._id(body.get("id"))
            current = db.execute("SELECT * FROM skill_studio_links WHERE id=? AND module=? AND skill_id=?",
                                 (rid,module,key)).fetchone()
            if not current:
                raise store.ResourceError("link_not_found",404)
            if type(body.get("baseRevision")) is not int or body["baseRevision"] != current["revision"]:
                raise store.ResourceError("revision_conflict",409)
        if action == "useful-link-delete":
            db.execute("DELETE FROM skill_studio_links WHERE id=?",(rid,))
        else:
            title,url,description = (body.get("title"),body.get("url"),body.get("description",""))
            if not all(isinstance(v,str) for v in (title,url,description)):
                raise store.ResourceError("invalid_link")
            if not title.strip() or len(title)>200 or len(url)>2048 or len(description)>2000 or any(ord(c)<32 for c in url):
                raise store.ResourceError("invalid_link")
            try:
                parsed = urlsplit(url)
                valid = parsed.scheme in {"http","https"} and parsed.hostname and not parsed.username and not parsed.password
                _ = parsed.port
            except ValueError:
                valid = False
            if not valid or "\\" in url or any(c.isspace() for c in url):
                raise store.ResourceError("invalid_link_url")
            if current:
                db.execute("""UPDATE skill_studio_links SET title=?,url=?,description=?,
                    revision=revision+1,updated=? WHERE id=?""",(title.strip(),url,description,store.now(),rid))
            else:
                position = db.execute("SELECT COALESCE(MAX(position),0)+1 FROM skill_studio_links WHERE module=? AND skill_id=?",(module,key)).fetchone()[0]
                stamp = store.now()
                db.execute("INSERT INTO skill_studio_links VALUES(?,?,?,?,?,?,?,1,?,?)",
                           (rid,module,key,title.strip(),url,description,position,stamp,stamp))
        store._audit(db,action,key or "module:"+module,detail="Private useful link changed")
        return {"id":rid}

def trash_list():
    with store._db() as db:
        return [dict(row) for row in db.execute("""SELECT r.id,r.name,r.category,t.deleted_at,r.revision
            FROM skill_studio_trash t JOIN resources r ON r.id=t.resource_id
            ORDER BY t.deleted_at DESC""")]

def trash_preview(key):
    with store._db() as db:
        identity(db,key)
        if key.startswith("project:"):
            raise store.ResourceError("project_skill_delete_requires_dependency_review",403)
        row = db.execute("SELECT revision,name FROM resources WHERE id=?",(key,)).fetchone()
        installations = [dict(r) for r in db.execute("""SELECT id,agent,scope,state,installed_hash,target FROM deployments
            WHERE resource_id=? AND state='installed'""",(key,))]
        return {"skillId":key,"name":row["name"],"revision":row["revision"],
                "installations":installations,"canTrash":True,
                "uninstallSupported":True}

def trash_change(body):
    key = store._id(body.get("skillId"))
    with store._db() as db:
        db.execute("BEGIN IMMEDIATE")
        row = db.execute("SELECT type,revision FROM resources WHERE id=?",(key,)).fetchone()
        if not row or row["type"]!="skill":
            raise store.ResourceError("skill_not_found",404)
        if type(body.get("baseRevision")) is not int or body["baseRevision"] != row["revision"]:
            raise store.ResourceError("revision_conflict",409)
        trashed = db.execute("SELECT 1 FROM skill_studio_trash WHERE resource_id=?",(key,)).fetchone()
        action = body.get("action")
        if action == "skill-trash":
            if trashed:
                raise store.ResourceError("skill_in_trash",409)
            installed = db.execute("SELECT 1 FROM deployments WHERE resource_id=? AND state='installed'",(key,)).fetchone()
            if installed and body.get("confirmation")!="Keep installed copies":
                raise store.ResourceError("installation_confirmation_required",409)
            if body.get("uninstall"):
                raise store.ResourceError("uninstall_not_implemented",422)
            db.execute("INSERT INTO skill_studio_trash VALUES(?,?)",(key,store.now()))
        elif action == "skill-trash-restore":
            if not trashed:
                raise store.ResourceError("skill_not_in_trash",409)
            db.execute("DELETE FROM skill_studio_trash WHERE resource_id=?",(key,))
        else:
            raise store.ResourceError("unknown_action",404)
        db.execute("UPDATE resources SET revision=revision+1,updated=? WHERE id=?",(store.now(),key))
        store._audit(db,action,key)
        return {"skillId":key,"revision":row["revision"]+1}

def purge(body):
    key=store._id(body.get("skillId"))
    with store._db() as db:
        ensure(db)
        db.execute("BEGIN IMMEDIATE")
        row=db.execute("""SELECT r.name,r.revision FROM resources r JOIN skill_studio_trash t
              ON t.resource_id=r.id WHERE r.id=? AND r.type='skill'""",(key,)).fetchone()
        if not row:raise store.ResourceError("skill_not_in_trash",409)
        if body.get("baseRevision")!=row["revision"] or body.get("confirmation")!=row["name"]:
            raise store.ResourceError("explicit_purge_confirmation_required",403)
        if db.execute("SELECT 1 FROM deployments WHERE resource_id=? AND state='installed'",(key,)).fetchone():
            raise store.ResourceError("uninstall_required_before_purge",409)
        ids=[r[0] for r in db.execute("SELECT id FROM drafts WHERE resource_id=? UNION SELECT id FROM versions WHERE resource_id=?",(key,key))]
        for identifier in ids:db.execute("DELETE FROM skill_studio_directories WHERE owner_id=?",(identifier,))
        db.execute("DELETE FROM skill_studio_version_labels WHERE resource_id=?",(key,))
        db.execute("DELETE FROM reviews WHERE version_id IN (SELECT id FROM versions WHERE resource_id=?)",(key,))
        db.execute("DELETE FROM deployments WHERE resource_id=?",(key,))
        db.execute("DELETE FROM drafts WHERE resource_id=?",(key,))
        db.execute("DELETE FROM versions WHERE resource_id=?",(key,))
        db.execute("DELETE FROM skill_studio_meta WHERE skill_id=?",(key,))
        db.execute("DELETE FROM skill_studio_links WHERE skill_id=?",(key,))
        db.execute("DELETE FROM skill_studio_file_recovery WHERE skill_id=?",(key,))
        import work_skill_upstream
        work_skill_upstream.ensure(db)
        db.execute("DELETE FROM skill_upstream_candidates WHERE resource_id=?",(key,))
        db.execute("DELETE FROM skill_upstream_baseline WHERE resource_id=?",(key,))
        db.execute("DELETE FROM skill_studio_trash WHERE resource_id=?",(key,))
        db.execute("DELETE FROM resources WHERE id=?",(key,))
        store._audit(db,"skill_purged",key,detail="Library record permanently removed; shared objects and backups not erased")
        return {"purged":True,"sharedObjectStoreRetained":True,"privateBackupsRetained":True}

def export_standard(version_id):
    """Standard agent package without KB Work management metadata."""
    item=store.version_detail(version_id)
    if store.detail(item["resource_id"])["type"]!="skill":
        raise store.ResourceError("not_a_skill",422)
    return pack_standard(item)

def pack_standard(item):
    import io
    import zipfile
    # Use the actual standard entry name, not a local display label.
    entry=item["files"].get("SKILL.md")
    if not isinstance(entry,str):
        raise store.ResourceError("skill_md_invalid",422)
    match=re.search(r"""(?m)^name:\s*['"]?([a-z][a-z0-9-]{0,63})['"]?\s*$""",entry.split("---",2)[1] if entry.startswith("---") and len(entry.split("---",2))==3 else "")
    if not match:
        raise store.ResourceError("invalid_skill_directory_name",422)
    name=match.group(1)
    actual=store.checked_files(item["files"],"skill")
    report=store.security_report("skill",actual)
    if any(f["rule"]=="possible_embedded_secret" for f in report["findings"]):
        raise store.ResourceError("export_possible_embedded_secret",403)
    # Reject known absolute local paths rather than stripping instructions.
    unix_roots=rb"/(?:home|Users)/[^/\s]+/"
    windows_roots=rb"[A-Z]:[\\/](?:Users|Documents and Settings)[\\/]"
    if any(re.search(rb"(?i)(?:"+unix_roots+b"|"+windows_roots+b")",raw) for raw in actual.values()):
        raise store.ResourceError("export_possible_private_path",403)
    with io.BytesIO() as out:
        with zipfile.ZipFile(out,"w",compression=zipfile.ZIP_DEFLATED) as z:
            for directory in item.get("directories",[]):
                z.writestr(name+"/"+store._clean_path(directory)+"/",b"")
            for rel,raw in sorted(actual.items()):
                z.writestr(name+"/"+rel,raw)
        return out.getvalue(),name+"-v"+item.get("label",str(item["sequence"]))+".zip"
