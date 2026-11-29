"""Reversible removal of eligible Project Skill roots. No core dependency deletion."""
from __future__ import annotations
import json
from pathlib import Path, PurePosixPath
import re
import project_skills
import work_project_skills_local as local
import work_project_skill_workspace as workspace
import work_resources as store

def ensure(db):
    db.execute("""CREATE TABLE IF NOT EXISTS project_skill_trash_v3 (
      skill_id TEXT PRIMARY KEY, name TEXT NOT NULL, original_path TEXT NOT NULL,
      trash_id TEXT NOT NULL, manifest TEXT NOT NULL, state TEXT NOT NULL,
      revision INTEGER NOT NULL, deleted_at TEXT NOT NULL)""")

def dependency_check(skill_id,source,metadata):
    # The current project's instruction files are the authoritative list of
    # required project skills. An absent instruction file is not proof of safety.
    base=local._base()
    agents=base/"AGENTS.md"
    if not agents.is_file() or agents.is_symlink() or agents.stat().st_size>2_000_000:
        return ["Project instructions unavailable; dependency safety cannot be established."]
    needles=[skill_id,metadata["name"],source.relative_to(base).as_posix(),source.parent.relative_to(base).as_posix()]
    try: content=agents.read_text(encoding="utf-8")
    except (OSError,UnicodeError):return ["Project instructions cannot be read safely."]
    if any(re.search(r"(?<![A-Za-z0-9_.-])"+re.escape(n)+r"(?![A-Za-z0-9_.-])",content,re.I) for n in needles if n):
        return ["Referenced by project instructions (AGENTS.md)."]
    if any((p/"SKILL.md").is_file() for p in source.parent.parents if p!=source.parent and base in p.parents):
        return ["Nested inside another authoritative Skill."]
    return []

def preview(skill_id):
    with workspace.locked():
        source,metadata=local._source(skill_id)
        reasons=dependency_check(skill_id,source,metadata)
        try:
            workspace.recover(skill_id,source.parent)
            _,manifest=workspace.read_tree(source.parent)
        except store.ResourceError as exc:
            reasons.append(exc.code);manifest=None
        return {"skillId":skill_id,"name":metadata["name"],"canTrash":not reasons,
                "reasons":reasons,"activeHash":workspace.digest(manifest) if manifest else None,
                "externalDependenciesUnknown":True}

def _paths(row):
    base=local._base()
    relative=PurePosixPath(row["original_path"])
    allowed=("agents","private","skills") if project_skills.EXTERNAL_DATA else (".agents","skills")
    if tuple(relative.parts[:len(allowed)])!=allowed or len(relative.parts)<=len(allowed) or any(p in (".","..") for p in relative.parts):
        raise store.ResourceError("unsafe_project_trash_path",403)
    root=base.joinpath(*relative.parts)
    if any(p.is_symlink() for p in (root,*root.parents) if p==base or base in p.parents):
        raise store.ResourceError("unsafe_project_trash_path",403)
    if not re.fullmatch(r"[a-f0-9]{32}",row["trash_id"]):
        raise store.ResourceError("unsafe_project_trash_path",403)
    dest=store.root()/"project-trash"/row["trash_id"]
    if dest.is_symlink() or dest.parent.is_symlink():
        raise store.ResourceError("unsafe_project_trash_path",403)
    return root,dest

def recover(row):
    if row["state"] not in ("prepared","restoring"):return row["state"]
    root,dest=_paths(row);manifest=json.loads(row["manifest"])
    original=root.is_dir() and workspace.read_tree(root)[1]==manifest
    removed=dest.is_dir() and workspace.read_tree(dest)[1]==manifest
    if original and not dest.exists():
        with store._db() as db:
            db.execute("DELETE FROM project_skill_trash_v3 WHERE skill_id=?",(row["skill_id"],))
            store._audit(db,"project_skill_trash_recovered","project:"+row["skill_id"])
        return "restored"
    if removed and not root.exists():
        with store._db() as db:
            db.execute("UPDATE project_skill_trash_v3 SET state='trashed' WHERE skill_id=?",(row["skill_id"],))
        return "trashed"
    raise store.ResourceError("project_trash_recovery_conflict",409)

def list_trash():
    with workspace.locked():
        with store._db() as db:
            ensure(db);rows=[dict(r) for r in db.execute("SELECT * FROM project_skill_trash_v3 ORDER BY deleted_at DESC")]
        result=[]
        for r in rows:
            try:state=recover(r)
            except (OSError,store.ResourceError):state="conflict"
            if state!="restored":result.append({"id":"project:"+r["skill_id"],"name":r["name"],
                "revision":r["revision"],"deleted_at":r["deleted_at"],"state":state})
        return result

def remove(body):
    skill_id=body.get("skillId")
    if body.get("confirmation")!="Move this Project Skill to Recycle Bin":
        raise store.ResourceError("explicit_project_delete_required",403)
    with workspace.locked():
        source,metadata=local._source(skill_id);root=source.parent
        if dependency_check(skill_id,source,metadata):
            raise store.ResourceError("project_skill_dependency_protected",403)
        workspace.recover(skill_id,root)
        files,manifest=workspace.read_tree(root)
        if body.get("activeHash")!=workspace.digest(manifest):
            raise store.ResourceError("project_skill_revision_conflict",409)
        workspace.archive(files,manifest)
        identifier=store.uid();dest=store.root()/"project-trash"/identifier
        dest.parent.mkdir(parents=True,mode=0o700,exist_ok=True)
        if dest.parent.is_symlink() or dest.parent.stat().st_dev!=root.stat().st_dev:
            raise store.ResourceError("project_trash_same_filesystem_required",503)
        relative=root.relative_to(local._base()).as_posix()
        with store._db() as db:
            ensure(db)
            db.execute("INSERT INTO project_skill_trash_v3 VALUES(?,?,?,?,?,'prepared',1,?)",
                (skill_id,metadata["name"],relative,identifier,json.dumps(manifest),store.now()))
        workspace.move_no_replace(root,dest)
        if workspace.read_tree(dest)[1]!=manifest:
            raise store.ResourceError("project_trash_recovery_conflict",409)
        with store._db() as db:
            db.execute("UPDATE project_skill_trash_v3 SET state='trashed' WHERE skill_id=?",(skill_id,))
            store._audit(db,"project_skill_trashed","project:"+skill_id)
        workspace.rebuild_index()
        return {"skillId":skill_id,"trashed":True,"revision":1}

def restore(body):
    skill_id=body.get("skillId")
    with workspace.locked():
        with store._db() as db:
            ensure(db);row=db.execute("SELECT * FROM project_skill_trash_v3 WHERE skill_id=?",(skill_id,)).fetchone()
        if not row:raise store.ResourceError("project_trash_not_found",404)
        row=dict(row)
        if body.get("baseRevision")!=row["revision"] or recover(row)!="trashed":
            raise store.ResourceError("project_trash_revision_conflict",409)
        root,dest=_paths(row);manifest=json.loads(row["manifest"])
        if root.exists() or root.is_symlink() or not root.parent.is_dir() or workspace.read_tree(dest)[1]!=manifest:
            raise store.ResourceError("project_trash_restore_conflict",409)
        if any((p/"SKILL.md").is_file() for p in root.parents if local._base() in p.parents):
            raise store.ResourceError("project_trash_restore_conflict",409)
        if any(item["id"]==skill_id for item in project_skills.registry()["skills"]):
            raise store.ResourceError("project_trash_restore_conflict",409)
        with store._db() as db:
            db.execute("UPDATE project_skill_trash_v3 SET state='restoring' WHERE skill_id=?",(skill_id,))
        workspace.move_no_replace(dest,root)
        if workspace.read_tree(root)[1]!=manifest:
            raise store.ResourceError("project_trash_recovery_conflict",409)
        with store._db() as db:
            db.execute("DELETE FROM project_skill_trash_v3 WHERE skill_id=?",(skill_id,))
            store._audit(db,"project_skill_restored","project:"+skill_id)
        workspace.rebuild_index()
        return {"skillId":skill_id,"restored":True}

def purge(body):
    import shutil
    skill_id=body.get("skillId")
    with workspace.locked():
        with store._db() as db:
            ensure(db);row=db.execute("SELECT * FROM project_skill_trash_v3 WHERE skill_id=?",(skill_id,)).fetchone()
        if not row:raise store.ResourceError("project_trash_not_found",404)
        row=dict(row)
        if body.get("baseRevision")!=row["revision"] or body.get("confirmation")!=row["name"]:
            raise store.ResourceError("explicit_purge_confirmation_required",403)
        if row["state"]!="purging" and recover(row)!="trashed":
            raise store.ResourceError("project_trash_revision_conflict",409)
        root,dest=_paths(row);manifest=json.loads(row["manifest"])
        if root.exists() or root.is_symlink():raise store.ResourceError("project_trash_restore_conflict",409)
        if row["state"]!="purging" and workspace.read_tree(dest)[1]!=manifest:
            raise store.ResourceError("project_trash_recovery_conflict",409)
        # User has explicitly chosen permanent removal. The immutable recovery
        # objects and independent backups are not erased by this operation.
        with store._db() as db:
            db.execute("UPDATE project_skill_trash_v3 SET state='purging' WHERE skill_id=?",(skill_id,))
            store._audit(db,"project_skill_purge_started","project:"+skill_id,detail="Verified manifest; explicit permanent library removal")
        if dest.exists():
            if dest.is_symlink() or not dest.is_dir():
                raise store.ResourceError("unsafe_project_trash_path",403)
            shutil.rmtree(dest)
        with store._db() as db:
            workspace.ensure(db)
            import work_skill_studio
            work_skill_studio.ensure(db)
            db.execute("DELETE FROM project_skill_versions_v3 WHERE skill_id=?",(skill_id,))
            db.execute("DELETE FROM project_skill_drafts_v3 WHERE skill_id=?",(skill_id,))
            db.execute("DELETE FROM skill_studio_meta WHERE skill_id=?",("project:"+skill_id,))
            db.execute("DELETE FROM skill_studio_links WHERE skill_id=?",("project:"+skill_id,))
            db.execute("DELETE FROM skill_studio_file_recovery WHERE skill_id=?",("project:"+skill_id,))
            db.execute("DELETE FROM project_skill_trash_v3 WHERE skill_id=?",(skill_id,))
            store._audit(db,"project_skill_purged","project:"+skill_id,detail="Private backup objects retained")
        return {"purged":True,"privateBackupsRetained":True}
