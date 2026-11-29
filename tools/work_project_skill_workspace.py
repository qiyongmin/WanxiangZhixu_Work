"""V3 Project Skill drafts. Explicit apply via Linux atomic directory exchange.
No execution, no central access, no writes outside the resolved Skill and private data root.
"""
from __future__ import annotations
import base64
import ctypes
try:
    import fcntl
except ImportError:
    fcntl=None
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import re
import stat
import tempfile
from contextlib import contextmanager
import work_resources as store
import work_project_skills_local as local
import project_skills

def ensure(db):
    db.execute("""CREATE TABLE IF NOT EXISTS project_skill_drafts_v3 (
        skill_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
        base_manifest TEXT NOT NULL, files TEXT NOT NULL, directories TEXT NOT NULL,
        updated TEXT NOT NULL)""")
    db.execute("""CREATE TABLE IF NOT EXISTS project_skill_versions_v3 (
        id TEXT PRIMARY KEY, skill_id TEXT NOT NULL, sequence INTEGER NOT NULL,
        label TEXT NOT NULL, manifest TEXT NOT NULL, created TEXT NOT NULL,
        UNIQUE(skill_id,sequence), UNIQUE(skill_id,label))""")
    db.execute("""CREATE TABLE IF NOT EXISTS project_skill_transactions_v3 (
        skill_id TEXT PRIMARY KEY, stage TEXT NOT NULL, base_manifest TEXT NOT NULL,
        next_manifest TEXT NOT NULL, revision INTEGER NOT NULL, label TEXT NOT NULL)""")

def clean_path(value):
    path=store._clean_path(value)
    for part in PurePosixPath(path).parts:
        if part.endswith((".", " ")) or re.search(r'[<>:"|?*\x00-\x1f]',part) or part.split(".")[0].upper() in (
          {"CON","PRN","AUX","NUL"}|{f"{p}{i}" for p in ("COM","LPT") for i in range(1,10)}):
            raise store.ResourceError("invalid_file_path")
    return path

def normalize(files, directories):
    actual=store.checked_files(files,"skill")
    if not isinstance(directories,list) or len(directories)>256:
        raise store.ResourceError("invalid_directories")
    dirs={clean_path(p) for p in directories}
    for path in actual:
        clean_path(path)
        if path!="SKILL.md" and path.endswith("/SKILL.md"):
            raise store.ResourceError("nested_skill_protected",403)
        dirs.update(p.as_posix() for p in PurePosixPath(path).parents if p.as_posix()!=".")
    dirs.update(p.as_posix() for path in list(dirs) for p in PurePosixPath(path).parents if p.as_posix()!='.')
    if len(dirs)>256 or dirs.intersection(actual):
        raise store.ResourceError("file_folder_collision")
    seen=set()
    for path in list(actual)+list(dirs):
        folded=path.casefold()
        if folded in seen:
            raise store.ResourceError("case_insensitive_collision")
        seen.add(folded)
    for path in dirs:
        if any(p.as_posix() in actual for p in PurePosixPath(path).parents):
            raise store.ResourceError("file_folder_collision")
    return actual,sorted(dirs)

def read_tree(root):
    if not root.is_dir() or root.is_symlink():
        raise store.ResourceError("unsafe_project_skill_source",403)
    files,dirs,mode,dir_mode={},[],{},{}
    total=0
    for folder,children,names in os.walk(root,followlinks=False):
        for name in sorted(children+names):
            path=Path(folder)/name
            rel=clean_path(path.relative_to(root).as_posix())
            info=path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise store.ResourceError("project_skill_symlink_protected",403)
            if stat.S_ISDIR(info.st_mode):
                dirs.append(rel);dir_mode[rel]=stat.S_IMODE(info.st_mode)
                continue
            if not stat.S_ISREG(info.st_mode) or info.st_nlink!=1 or info.st_mode & 0o7000:
                raise store.ResourceError("unsafe_project_skill_file",403)
            if rel!="SKILL.md" and path.name=="SKILL.md":
                raise store.ResourceError("nested_skill_protected",403)
            if info.st_size>store.MAX_FILE_BYTES or len(files)>=store.MAX_FILES:
                raise store.ResourceError("project_skill_size_limit",413)
            fd=os.open(path,os.O_RDONLY|getattr(os,"O_NOFOLLOW",0))
            with os.fdopen(fd,"rb") as stream:
                raw=stream.read(store.MAX_FILE_BYTES+1)
            total+=len(raw)
            if len(raw)>store.MAX_FILE_BYTES or total>store.MAX_BYTES:
                raise store.ResourceError("project_skill_size_limit",413)
            try: files[rel]=raw.decode("utf-8")
            except UnicodeDecodeError: files[rel]={"base64":base64.b64encode(raw).decode("ascii")}
            mode[rel]=stat.S_IMODE(info.st_mode)
    actual,dirs=normalize(files,dirs)
    manifest={"files":{p:{"sha256":hashlib.sha256(raw).hexdigest(),"size":len(raw),"mode":mode[p]}
                 for p,raw in sorted(actual.items())},
              "directories":{p:dir_mode.get(p,0o700) for p in dirs},
              "rootMode":stat.S_IMODE(root.stat().st_mode)}
    return files,manifest

def digest(manifest):
    return hashlib.sha256(json.dumps(manifest,sort_keys=True,separators=(",",":")).encode()).hexdigest()

def archive(files,manifest):
    for path,raw in store.checked_files(files,"skill").items():
        if store._save_object(raw)!=manifest["files"][path]["sha256"]:
            raise store.ResourceError("project_snapshot_integrity",409)

def version_files(manifest):
    files={}
    for path,meta in manifest["files"].items():
        sha=meta["sha256"]
        if not re.fullmatch(r"[a-f0-9]{64}",sha):
            raise store.ResourceError("invalid_snapshot",409)
        obj=store.root()/"objects"/sha[:2]/sha
        if obj.is_symlink() or not obj.is_file():
            raise store.ResourceError("object_integrity_error",409)
        raw=obj.read_bytes()
        if hashlib.sha256(raw).hexdigest()!=sha:
            raise store.ResourceError("object_integrity_error",409)
        try: files[path]=raw.decode("utf-8")
        except UnicodeDecodeError: files[path]={"base64":base64.b64encode(raw).decode("ascii")}
    return files

@contextmanager
def locked():
    if fcntl is None:
        raise store.ResourceError('atomic_project_apply_unavailable',503)
    base=store.root()
    base.mkdir(parents=True,exist_ok=True,mode=0o700)
    path=base/"project-skill-v3.lock"
    fd=os.open(path,os.O_CREAT|os.O_RDWR|getattr(os,"O_NOFOLLOW",0),0o600)
    with os.fdopen(fd,"rb") as stream:
        fcntl.flock(stream,fcntl.LOCK_EX)
        yield

def _rename(a,b,flag):
    # No non-atomic fallback: WSL/Linux must support RENAME_EXCHANGE.
    libc=ctypes.CDLL(None,use_errno=True)
    fn=getattr(libc,"renameat2",None)
    if fn is None:
        raise store.ResourceError("atomic_project_apply_unavailable",503)
    fn.argtypes=[ctypes.c_int,ctypes.c_char_p,ctypes.c_int,ctypes.c_char_p,ctypes.c_uint]
    fn.restype=ctypes.c_int
    if fn(-100,os.fsencode(a),-100,os.fsencode(b),flag)!=0:
        raise store.ResourceError("atomic_project_apply_failed",503)

def exchange(a,b):
    _rename(a,b,2)

def move_no_replace(a,b):
    _rename(a,b,1)

def rebuild_index():
    try:
        project_skills.INDEX.parent.mkdir(parents=True,exist_ok=True)
        project_skills.PUBLIC_CATALOG.parent.mkdir(parents=True,exist_ok=True)
        project_skills.INDEX.write_text(project_skills.serialized(),encoding='utf-8')
        project_skills.PUBLIC_CATALOG.write_text(project_skills.public_serialized(),encoding='utf-8')
    except (OSError,ValueError):
        return False
    return True

def recover(skill_id,root):
    with store._db() as db:
        ensure(db)
        row=db.execute("SELECT * FROM project_skill_transactions_v3 WHERE skill_id=?",(skill_id,)).fetchone()
    if not row:
        return
    stage=store.root()/"project-staging"/row["stage"]
    if not re.fullmatch(r"apply-[a-zA-Z0-9_-]+",row["stage"]) or stage.is_symlink():
        raise store.ResourceError("project_recovery_required",409)
    base=json.loads(row["base_manifest"]);next_manifest=json.loads(row["next_manifest"])
    _,current=read_tree(root)
    if stage.is_dir():
        _,staged=read_tree(stage)
        if current==next_manifest and staged==base:
            exchange(root,stage)
            _,current=read_tree(root)
        elif not (current==base and staged==next_manifest):
            raise store.ResourceError("project_recovery_conflict",409)
    if current!=base:
        raise store.ResourceError("project_recovery_conflict",409)
    with store._db() as db:
        db.execute("DELETE FROM project_skill_transactions_v3 WHERE skill_id=?",(skill_id,))
        store._audit(db,"project_skill_apply_recovered","project:"+skill_id)
    # Keep the stage in the private data root as a recovery artifact.
    # No deletion of a user's file tree occurs here.

def _view(skill_id):
    source,metadata=local._source(skill_id)
    root=source.parent
    recover(skill_id,root)
    files,active=read_tree(root)
    with store._db() as db:
        ensure(db)
        draft=db.execute("SELECT * FROM project_skill_drafts_v3 WHERE skill_id=?",(skill_id,)).fetchone()
        versions=[dict(r) for r in db.execute("""SELECT id,sequence,label,created
             FROM project_skill_versions_v3 WHERE skill_id=? ORDER BY sequence DESC""",(skill_id,))]
    if draft:
        draft=dict(draft)
        for k in ("base_manifest","files","directories"):draft[k]=json.loads(draft[k])
    return {"id":skill_id,"name":metadata["name"],"description":metadata["description"],
            "files":files,"directories":list(active["directories"]),"activeHash":digest(active),
            "draft":draft,"versions":versions,"conflict":bool(draft and draft["base_manifest"]!=active)}

def view(skill_id):
    with locked():
        return _view(skill_id)

def save(body):
    skill_id=body.get("skillId")
    with locked():
        info=_view(skill_id)
        source,_=local._source(skill_id)
        _,active=read_tree(source.parent)
        old=info["draft"]
        rev=old["revision"] if old else 0
        if type(body.get("baseRevision")) is not int or body["baseRevision"]!=rev:
            raise store.ResourceError("revision_conflict",409)
        if not old and body.get("activeHash")!=digest(active):
            raise store.ResourceError("project_skill_revision_conflict",409)
        files=body.get("files")
        _,dirs=normalize(files,body.get("directories",[]))
        baseline=old["base_manifest"] if old else active
        with store._db() as db:
            ensure(db)
            from work_skill_studio import record_removed_files
            record_removed_files(db,"project:"+skill_id,old or info,files,dirs)
            db.execute("INSERT OR REPLACE INTO project_skill_drafts_v3 VALUES(?,?,?,?,?,?)",
                (skill_id,rev+1,json.dumps(baseline),json.dumps(files),json.dumps(dirs),store.now()))
            store._audit(db,"project_skill_draft_saved","project:"+skill_id)
        return _view(skill_id)

def add_version(db,skill_id,label,manifest):
    seq=db.execute("SELECT COALESCE(MAX(sequence),0)+1 FROM project_skill_versions_v3 WHERE skill_id=?",(skill_id,)).fetchone()[0]
    identifier=store.uid()
    label=label or str(seq)
    if not isinstance(label,str) or not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]{0,39}",label):
        raise store.ResourceError("invalid_version_label")
    if db.execute("SELECT 1 FROM project_skill_versions_v3 WHERE skill_id=? AND label=?",(skill_id,label)).fetchone():
        raise store.ResourceError("version_label_exists",409)
    db.execute("INSERT INTO project_skill_versions_v3 VALUES(?,?,?,?,?,?)",
               (identifier,skill_id,seq,label,json.dumps(manifest),store.now()))
    return identifier

def apply(body):
    skill_id=body.get("skillId")
    if body.get("confirmation")!="Apply this Project Skill draft":
        raise store.ResourceError("explicit_skill_apply_confirmation_required",403)
    with locked():
        info=_view(skill_id)
        draft=info["draft"]
        if not draft or body.get("baseRevision")!=draft["revision"] or info["conflict"]:
            raise store.ResourceError("project_skill_revision_conflict",409)
        source,metadata=local._source(skill_id);root=source.parent
        original,base=read_tree(root)
        if base!=draft["base_manifest"]:
            raise store.ResourceError("project_skill_revision_conflict",409)
        actual,dirs=normalize(draft["files"],draft["directories"])
        parent=store.root()/"project-staging"
        parent.mkdir(mode=0o700,parents=True,exist_ok=True)
        if parent.is_symlink() or parent.stat().st_dev!=root.stat().st_dev:
            raise store.ResourceError("atomic_project_apply_unavailable",503)
        stage=Path(tempfile.mkdtemp(prefix="apply-",dir=parent))
        journal=False
        try:
            for rel in dirs:
                path=stage/rel;path.mkdir(parents=True,exist_ok=True)
            for rel,raw in actual.items():
                target=stage/rel
                with target.open("xb") as stream:stream.write(raw);stream.flush();os.fsync(stream.fileno())
                target.chmod(base["files"].get(rel,{}).get("mode",0o600))
            for rel in sorted(dirs,key=lambda p:p.count("/"),reverse=True):
                (stage/rel).chmod(base["directories"].get(rel,0o700))
            stage.chmod(base["rootMode"])
            try:
                parsed=project_skills.frontmatter(stage/"SKILL.md")
            except (ValueError,KeyError,UnicodeError) as exc:
                raise store.ResourceError("invalid_project_skill_frontmatter",422) from exc
            for rel,raw in actual.items():
                if rel.lower().endswith(".json"):
                    try:json.loads(raw)
                    except (ValueError,UnicodeError) as exc:raise store.ResourceError("invalid_project_skill_json",422) from exc
            if parsed["id"]!=skill_id or parsed["scope"]!=metadata["scope"]:
                raise store.ResourceError("project_skill_identity_or_scope_change",409)
            _,next_manifest=read_tree(stage)
            if read_tree(root)[1]!=base:
                raise store.ResourceError("project_skill_revision_conflict",409)
            archive(original,base);archive(draft["files"],next_manifest)
            label=body.get("label","")
            with store._db() as db:
                ensure(db)
                if label and (not isinstance(label,str) or not re.fullmatch(r"[0-9A-Za-z][0-9A-Za-z._-]{0,39}",label)
                      or db.execute("SELECT 1 FROM project_skill_versions_v3 WHERE skill_id=? AND label=?",(skill_id,label)).fetchone()):
                    raise store.ResourceError("invalid_or_duplicate_version_label",409)
                db.execute("INSERT INTO project_skill_transactions_v3 VALUES(?,?,?,?,?,?)",
                    (skill_id,stage.name,json.dumps(base),json.dumps(next_manifest),draft["revision"],label))
            journal=True
            exchange(root,stage)
            if read_tree(stage)[1]!=base or read_tree(root)[1]!=next_manifest:
                raise store.ResourceError("project_skill_apply_verification_failed",409)
            with store._db() as db:
                previous=db.execute("SELECT manifest FROM project_skill_versions_v3 WHERE skill_id=? ORDER BY sequence DESC LIMIT 1",(skill_id,)).fetchone()
                if not previous or json.loads(previous[0])!=base:
                    add_version(db,skill_id,"observed-"+store.uid()[:12],base)
                version=add_version(db,skill_id,label,next_manifest)
                db.execute("DELETE FROM project_skill_drafts_v3 WHERE skill_id=?",(skill_id,))
                db.execute("DELETE FROM project_skill_transactions_v3 WHERE skill_id=?",(skill_id,))
                store._audit(db,"project_skill_applied","project:"+skill_id,version)
            journal=False
            rebuild_index()
            # The prior tree is kept as a private recovery artifact.
            return _view(skill_id)
        except BaseException:
            if journal:
                recover(skill_id,root)
            raise
        finally:
            # Unjournaled staging is disposable only if it never held the original tree.
            # Retain all candidates, including failed ones, for manual diagnosis.
            pass

def read_version(skill_id,version_id):
    with locked():
        _view(skill_id)
        with store._db() as db:
            row=db.execute("SELECT * FROM project_skill_versions_v3 WHERE skill_id=? AND id=?",
                (skill_id,store._id(version_id))).fetchone()
        if not row:raise store.ResourceError("version_not_found",404)
        item=dict(row);manifest=json.loads(item["manifest"])
        item["files"]=version_files(manifest);item["directories"]=list(manifest["directories"])
        return item

def restore_draft(body):
    skill_id=body.get("skillId")
    version=read_version(skill_id,body.get("versionId"))
    return save({**body,"files":version["files"],"directories":version["directories"]})
