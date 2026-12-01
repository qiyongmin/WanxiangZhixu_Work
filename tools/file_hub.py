"""Unified File Hub: local canonical files, stable IDs, revisions and relationships.

This module owns only library/ and content/file-hub/. It never modifies legacy
Work Hub records or externally located project files.
"""
from __future__ import annotations
import base64
import contextlib
import hashlib
import importlib
import sys
import json
import mimetypes
import os
from pathlib import Path
import re
import shutil
import sqlite3
import tempfile
import threading
import time
import uuid
import zipfile

ROOT = Path(__file__).resolve().parent.parent
LIBRARY = Path(os.environ.get("KB_FILE_HUB_LIBRARY",str(ROOT / "library"))).resolve()
DATA = Path(os.environ.get("KB_FILE_HUB_DATA",str(ROOT / "content" / "file-hub"))).resolve()
DB = DATA / "catalog.sqlite3"
VERSIONS = DATA / "versions"
TRASH = DATA / "trash"
TOP = ("Projects", "General", "Shared")
MAX_FILE = 100 * 1024 * 1024
MAX_HISTORY = 20
_lock = threading.RLock()

class Conflict(ValueError):
    def __init__(self, message, *, code=None, details=None):
        super().__init__(message)
        self.code=code
        self.details=details or {}
class Missing(ValueError): pass


def _local_legacy_extension():
    try:
        return importlib.import_module("work_local_extensions")
    except ModuleNotFoundError as error:
        if error.name == "work_local_extensions":
            return None
        raise

def _db():
    DATA.mkdir(parents=True, exist_ok=True)
    con = sqlite3.connect(DB, timeout=20)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA journal_mode=WAL")
    con.execute("PRAGMA foreign_keys=ON")
    con.execute("""CREATE TABLE IF NOT EXISTS files(
      id TEXT PRIMARY KEY, path TEXT UNIQUE NOT NULL, sha TEXT NOT NULL,
      size INTEGER NOT NULL, mtime_ns INTEGER NOT NULL, inode TEXT,
      revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
      indexed_at REAL NOT NULL DEFAULT 0, created REAL NOT NULL,
      updated REAL NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS versions(
      file_id TEXT, revision INTEGER, sha TEXT, size INTEGER, source TEXT,
      locked INTEGER NOT NULL DEFAULT 0, at REAL,
      PRIMARY KEY(file_id,revision))""")
    con.execute("""CREATE TABLE IF NOT EXISTS documents(
      file_id TEXT PRIMARY KEY, display_name TEXT NOT NULL,
      business_version TEXT, last_uploaded_name TEXT, updated REAL NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS document_versions(
      file_id TEXT NOT NULL, revision INTEGER NOT NULL, business_version TEXT,
      PRIMARY KEY(file_id,revision))""")
    con.execute("""CREATE TABLE IF NOT EXISTS material_version_pins(
      file_id TEXT NOT NULL, material_id TEXT NOT NULL, revision INTEGER NOT NULL,
      created REAL NOT NULL, PRIMARY KEY(file_id,material_id))""")
    con.execute("""CREATE TABLE IF NOT EXISTS links(
      file_id TEXT, target_type TEXT, target_id TEXT, relation TEXT DEFAULT 'related',
      PRIMARY KEY(file_id,target_type,target_id,relation))""")
    con.execute("""CREATE TABLE IF NOT EXISTS file_revision_link_pins(
      file_id TEXT NOT NULL,revision INTEGER NOT NULL,created REAL NOT NULL,
      PRIMARY KEY(file_id,revision))""")
    con.execute("""CREATE TABLE IF NOT EXISTS resource_version_pins(
      file_id TEXT NOT NULL, resource_id TEXT NOT NULL, revision INTEGER NOT NULL,
      PRIMARY KEY(file_id,resource_id,revision))""")
    con.execute("""CREATE TABLE IF NOT EXISTS note_page_version_pins(
      file_id TEXT NOT NULL, page_id TEXT NOT NULL, ref_id TEXT NOT NULL,
      revision INTEGER NOT NULL, created REAL NOT NULL,
      PRIMARY KEY(file_id,page_id,ref_id))""")
    con.execute("""CREATE TABLE IF NOT EXISTS tags(
      file_id TEXT, tag TEXT, PRIMARY KEY(file_id,tag))""")
    con.execute("""CREATE TABLE IF NOT EXISTS audit(
      id TEXT PRIMARY KEY, file_id TEXT, operation TEXT, detail TEXT, at REAL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS pending(
      path TEXT PRIMARY KEY, reason TEXT, candidates TEXT, at REAL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS shortcuts(
      id TEXT PRIMARY KEY, file_id TEXT NOT NULL, folder TEXT NOT NULL,
      created REAL NOT NULL, UNIQUE(file_id,folder))""")
    con.execute("""CREATE TABLE IF NOT EXISTS retired_paths(
      file_id TEXT PRIMARY KEY, original_path TEXT NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS file_delete_operations(
      operation_id TEXT PRIMARY KEY,file_id TEXT NOT NULL,path TEXT NOT NULL,
      sha TEXT NOT NULL,revision INTEGER NOT NULL,state TEXT NOT NULL,created REAL NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS file_upload_operations(
      operation_id TEXT PRIMARY KEY, path TEXT NOT NULL, sha TEXT NOT NULL,
      stage_name TEXT NOT NULL, state TEXT NOT NULL, file_id TEXT,
      created REAL NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS media_aliases(
      media_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, material_id TEXT,
      sha TEXT NOT NULL, file_name TEXT NOT NULL, created REAL NOT NULL)""")
    try:
        con.execute("CREATE VIRTUAL TABLE IF NOT EXISTS search USING fts5(file_id UNINDEXED, path, body)")
    except sqlite3.OperationalError: pass
    return con

def _init():
    for top in TOP: (LIBRARY / top).mkdir(parents=True,exist_ok=True)
    VERSIONS.mkdir(parents=True,exist_ok=True)
    TRASH.mkdir(parents=True,exist_ok=True)

def _rel(value, *, allow_root=False):
    if not isinstance(value,str): raise ValueError("Invalid path")
    value=value.replace("\\","/")
    if (not value and allow_root): return ""
    parts=value.split("/")
    if not parts or parts[0] not in TOP or any(
      part in ("",".","..") or part.startswith(".") or ":" in part or "\x00" in part
      for part in parts):
        raise ValueError("Path must be within a library collection")
    return "/".join(parts)

def _path(rel):
    rel=_rel(rel)
    path=LIBRARY.joinpath(*rel.split("/"))
    # Reject symlinks anywhere in the path, including the final item.
    cur=LIBRARY
    for part in rel.split("/"):
        cur=cur/part
        if cur.is_symlink():raise ValueError("Symlink paths are not supported")
    if not path.resolve().is_relative_to(LIBRARY.resolve()):
        raise ValueError("Path outside library")
    return path

def _file(fid,con):
    row=con.execute("SELECT * FROM files WHERE id=?",(fid,)).fetchone()
    if not row:raise Missing("File not found")
    return row

def _sha(path):
    h=hashlib.sha256()
    with path.open("rb") as stream:
        for b in iter(lambda:stream.read(1024*1024),b""):h.update(b)
    return h.hexdigest()

def _stat(path):
    st=path.stat()
    return st.st_size,st.st_mtime_ns,str(st.st_dev)+":"+str(st.st_ino)

def _audit(con,fid,op,detail=""):
    con.execute("INSERT INTO audit VALUES(?,?,?,?,?)",
                (uuid.uuid4().hex,fid,op,json.dumps(detail,ensure_ascii=False),time.time()))

def _blob(sha):return VERSIONS / sha[:2] / sha

def _preserve(path,sha):
    target=_blob(sha)
    if target.exists():return
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent,delete=False) as tmp:
        name=tmp.name
        with path.open("rb") as src:shutil.copyfileobj(src,tmp,1024*1024)
        tmp.flush();os.fsync(tmp.fileno())
    if hashlib.sha256(Path(name).read_bytes()).hexdigest()!=sha:
        Path(name).unlink(missing_ok=True)
        raise Conflict("Concurrent file modification")
    os.replace(name,target)

def _index(con,fid,path,rev):
    ext=path.suffix.lower()
    body=""
    try:
        if ext in (".md",".txt",".csv",".json",".py",".html",".css",".js",".xml",".svg"):
            if path.stat().st_size<=2_000_000:
                body=path.read_text(encoding="utf-8",errors="replace")
                if ext in (".html",".svg"):
                    body=re.sub(r"<[^>]+>"," ",body)
        elif ext==".pdf" and path.stat().st_size<=25_000_000:
            try:
                import fitz
                with fitz.open(path) as doc:
                    body=" ".join(page.get_text() for page in doc)[:500_000]
            except ImportError:
                # Native stdlib extractor preserves partial text on systems
                # without PyMuPDF; never send private files externally.
                import pdf_text
                body=pdf_text.extract_pdf_text(path.read_bytes()).get("text","")[:500_000]
        elif ext in (".docx",".pptx",".xlsx") and path.stat().st_size<=35_000_000:
            import zipfile
            with zipfile.ZipFile(path) as z:
                names=[n for n in z.namelist() if
                   (ext==".docx" and n.startswith("word/") and n.endswith(".xml")) or
                   (ext==".pptx" and n.startswith("ppt/slides/slide") and n.endswith(".xml")) or
                   (ext==".xlsx" and n.startswith("xl/") and n.endswith(".xml"))]
                chunks=[]
                budget=3_000_000
                for n in names[:100]:
                    size=z.getinfo(n).file_size
                    if size>1_000_000 or size>budget:continue
                    budget-=size
                    chunks.append(re.sub(r"<[^>]+>"," ",z.read(n).decode("utf-8",errors="replace")))
                body=" ".join(chunks)[:500_000]
    except Exception:
        # Unparseable/broken Office or PDF documents remain downloadable.
        # One unsupported source must not break an entire library scan.
        body=""
    try:
        con.execute("DELETE FROM search WHERE file_id=?",(fid,))
        con.execute("INSERT INTO search(file_id,path,body) VALUES(?,?,?)",
                    (fid,path.name,body[:700_000]))
    except sqlite3.OperationalError:pass
    con.execute("UPDATE files SET indexed_at=? WHERE id=?",(time.time(),fid))

def _add(con,rel,path,source="discovered"):
    sha=_sha(path)
    _preserve(path,sha)
    size,mtime,inode=_stat(path)
    fid="file_"+uuid.uuid4().hex
    now=time.time()
    con.execute("INSERT INTO files VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                (fid,rel,sha,size,mtime,inode,1,0,0,now,now))
    _audit(con,fid,"created",{"path":rel,"source":source})
    _index(con,fid,path,1)
    return fid

def _versions(con,fid):return con.execute(
  "SELECT * FROM versions WHERE file_id=? ORDER BY revision",(fid,)).fetchall()

_VERSION_SUFFIX = re.compile(r'(?i)[\s_.-]+(?:v(?:er(?:sion)?)?[\s_.-]*)(\d+(?:[._-]\d+)*)\s*$')

def _business_identity(name):
    stem=Path(name).stem
    matched=_VERSION_SUFFIX.search(stem)
    label=stem[:matched.start()].strip(' ._-') if matched else stem
    return label+Path(name).suffix, ('V'+matched.group(1).replace('_','.').replace('-','.')) if matched else None

def version_candidates(name, linked_ids):
    """Read-only candidates constrained to explicit Work Material file IDs."""
    if not isinstance(linked_ids,list) or len(linked_ids)>200 or any(
        not isinstance(item,str) or not re.fullmatch(r'file_[0-9a-f]{32}',item)
        for item in linked_ids):
        raise ValueError('Invalid material candidate IDs')
    base,_=_business_identity(name)
    with _db() as con:
        out=[]
        for fid in dict.fromkeys(linked_ids):
            row=con.execute("SELECT * FROM files WHERE id=? AND deleted=0",(fid,)).fetchone()
            if not row:continue
            doc=con.execute("SELECT * FROM documents WHERE file_id=?",(fid,)).fetchone()
            canonical=doc['display_name'] if doc else _business_identity(Path(row['path']).name)[0]
            if canonical.casefold()!=base.casefold():continue
            out.append({'fileId':fid,'name':Path(row['path']).name,'displayName':canonical,
                        'revision':row['revision'],
                        'businessVersion':doc['business_version'] if doc else _business_identity(Path(row['path']).name)[1],
                        'size':row['size']})
        return out


def _record_changed(con,row,path,source):
    size,mtime,inode=_stat(path)
    sha=_sha(path)
    if sha==row["sha"]:
        con.execute("UPDATE files SET mtime_ns=?,inode=?,size=? WHERE id=?",
                    (mtime,inode,size,row["id"]))
        return
    oldpath=_path(row["path"])
    # Prior content must have been snapshotted before external edit. If missing,
    # never manufacture an unavailable historical revision.
    old=_blob(row["sha"])
    versions=_versions(con,row["id"])
    if len(versions)>=MAX_HISTORY:
        # Never discard history after an external write. Temporarily exceed the
        # limit and expose the exception for manual review instead.
        _audit(con,row["id"],"history-overflow",{"newSha":sha,"count":len(versions)})
    if old.exists():
        con.execute("INSERT OR IGNORE INTO versions VALUES(?,?,?,?,?,?,?)",
           (row["id"],row["revision"],row["sha"],row["size"],source,0,time.time()))
    _preserve(path,sha)
    rev=row["revision"]+1
    con.execute("UPDATE files SET sha=?,size=?,mtime_ns=?,inode=?,revision=?,updated=? WHERE id=?",
                (sha,size,mtime,inode,rev,time.time(),row["id"]))
    _audit(con,row["id"],"modified",{"from":row["sha"],"to":sha,"source":source})
    _index(con,row["id"],path,rev)

def recover_deletes():
    """Conservatively roll back a move whose catalog commit never completed."""
    with _lock, _db() as con:
        for op in con.execute("SELECT * FROM file_delete_operations WHERE state IN ('restore_intent','restore_committed')").fetchall():
            row=con.execute("SELECT * FROM files WHERE id=?",(op["file_id"],)).fetchone()
            if not row:continue
            try:
                dst=_path(op["path"]);trash=TRASH/(row["id"]+".bin")
                if row["deleted"] and trash.is_file() and _sha(trash)==op["sha"]:
                    if dst.is_file() and os.path.samefile(dst,trash):dst.unlink()
                    if not dst.exists():con.execute("UPDATE file_delete_operations SET state='rolled_back' WHERE operation_id=?",(op["operation_id"],))
                elif not row["deleted"] and row["path"]==op["path"] and dst.is_file():
                    if trash.is_file() and os.path.samefile(dst,trash):trash.unlink()
                    if not trash.exists():con.execute("UPDATE file_delete_operations SET state='complete' WHERE operation_id=?",(op["operation_id"],))
            except (OSError,ValueError):continue
        for op in con.execute("SELECT * FROM file_delete_operations WHERE state='intent'").fetchall():
            row=con.execute("SELECT * FROM files WHERE id=?",(op["file_id"],)).fetchone()
            if not row:continue
            if row["deleted"]:
                con.execute("UPDATE file_delete_operations SET state='complete' WHERE operation_id=?",(op["operation_id"],))
                continue
            if row["path"]!=op["path"] or row["sha"]!=op["sha"] or row["revision"]!=op["revision"]:continue
            try:
                src=_path(op["path"]);trash=TRASH/(row["id"]+".bin")
                if not src.exists() and trash.is_file() and not trash.is_symlink() and _sha(trash)==op["sha"]:
                    # Link first: no external destination can be overwritten.
                    os.link(trash,src)
                    trash.unlink()
                if src.is_file() and _sha(src)==op["sha"] and not trash.exists():
                    con.execute("UPDATE file_delete_operations SET state='rolled_back' WHERE operation_id=?",(op["operation_id"],))
            except (OSError,ValueError):continue

def recover_uploads():
    """Replay only journaled, hash-verified staging bytes; never claim an unrelated destination."""
    with _lock:
        with _db() as con:
            pending=con.execute("SELECT * FROM file_upload_operations WHERE state!='complete'").fetchall()
        for row in pending:
            try:
                dest=_path(row["path"])
                stage=dest.parent/row["stage_name"]
                if stage.is_symlink() or not stage.is_file() or _sha(stage)!=row["sha"]:continue
                if dest.exists() and (not dest.is_file() or not os.path.samefile(stage,dest)):continue
                upload(str(Path(row["path"]).parent),dest.name,stage.read_bytes(),operation_id=row["operation_id"])
            except (ValueError,OSError,sqlite3.Error):
                continue

def reconcile():
    """Startup/on-demand scan. Ambiguous same-content moves never reassigned."""
    with _lock:
        _init()
        recover_deletes()
        recover_uploads()
        with _db() as con:
            # Never let the scanner claim a destination from an interrupted upload.
            recovering={r["path"] for r in con.execute("SELECT path FROM file_upload_operations WHERE state!='complete'")}
            rows=con.execute("SELECT * FROM files WHERE deleted=0").fetchall()
            known={r["path"]:r for r in rows}
            found={}
            for base, dirs, files in os.walk(LIBRARY,followlinks=False):
                dirs[:]=[d for d in dirs if not (Path(base)/d).is_symlink() and not d.startswith(".")]
                for name in files:
                    p=Path(base)/name
                    if p.is_symlink() or name.startswith("."):continue
                    rel=p.relative_to(LIBRARY).as_posix()
                    if rel in recovering and rel not in known:continue
                    if p.stat().st_size>MAX_FILE:continue
                    found[rel]=p
            missing=[r for r in rows if r["path"] not in found]
            new=[(rel,p) for rel,p in found.items() if rel not in known]
            # Trust inode match when unambiguous, otherwise preserve pending state.
            consumed=set()
            for rel,p in new:
                size,mtime,inode=_stat(p)
                possible=[r for r in missing if r["inode"]==inode and r["size"]==size and r["id"] not in consumed]
                digest=_sha(p)
                possible=[r for r in missing if r["id"] not in consumed and (r["inode"]==inode or r["sha"]==digest)]
                # Require inode, content and same parent for unattended rename.
                # Cross-directory moves and hash-only matches need human review.
                certain=len(possible)==1 and possible[0]["inode"]==inode and possible[0]["sha"]==digest and Path(possible[0]["path"]).parent==Path(rel).parent
                if certain:
                    r=possible[0]
                    con.execute("UPDATE files SET path=?,mtime_ns=?,inode=?,updated=? WHERE id=?",
                                (rel,mtime,inode,time.time(),r["id"]))
                    consumed.add(r["id"])
                    _audit(con,r["id"],"externally-moved",{"from":r["path"],"to":rel})
                    _index(con,r["id"],p,r["revision"])
                elif possible:
                    con.execute("INSERT OR REPLACE INTO pending VALUES(?,?,?,?)",
                                (rel,"External identity requires confirmation",json.dumps([r["id"] for r in possible]),time.time()))
                else:
                    retired=con.execute("SELECT * FROM files WHERE path=? AND deleted!=0",(rel,)).fetchone()
                    if retired:_release_retired_path(con,retired)
                    _add(con,rel,p)
            for rel,p in found.items():
                if rel not in known:continue
                r=known[rel]
                size,mtime,inode=_stat(p)
                if size!=r["size"] or mtime!=r["mtime_ns"] or inode!=r["inode"]:
                    _record_changed(con,r,p,"external")
            # Missing paths are never automatically deleted; avoid spamming
            # a new audit record on every HTTP refresh.
            for r in missing:
                if r["id"] not in consumed:
                    exists=con.execute("SELECT 1 FROM pending WHERE path=?",(r["path"],)).fetchone()
                    if not exists:
                        con.execute("INSERT INTO pending VALUES(?,?,?,?)",
                                    (r["path"],"Source file missing",json.dumps([r["id"]]),time.time()))
                        _audit(con,r["id"],"missing-on-disk",{"path":r["path"]})
            for rel in found:
                if con.execute("SELECT 1 FROM files WHERE path=? AND deleted=0",(rel,)).fetchone():
                    con.execute("DELETE FROM pending WHERE path=?",(rel,))

def integrity_report():
    """Report only; never remove a missing identity or claim an ambiguous file."""
    with _lock,_db() as con:
        missing=[{"id":r["id"],"path":r["path"],"revision":r["revision"]} for r in con.execute("SELECT * FROM files WHERE deleted=0") if source_missing(r)]
        pending=[dict(r) for r in con.execute("SELECT * FROM pending ORDER BY path")]
        for item in pending:
            try:item["candidates"]=json.loads(item["candidates"])
            except (TypeError,ValueError):item["candidates"]=[]
        uploads=[dict(r) for r in con.execute("SELECT operation_id,path,state,created FROM file_upload_operations WHERE state!='complete'")]
        deletes=[dict(r) for r in con.execute("SELECT operation_id,path,state,created FROM file_delete_operations WHERE state NOT IN ('complete','rolled_back')")]
        pins=[dict(r) for r in con.execute("SELECT p.file_id AS fileId,p.revision,f.path FROM file_revision_link_pins p JOIN files f ON f.id=p.file_id ORDER BY f.path,p.revision")]
        return {"missing":missing,"pending":pending,"uploads":uploads,"deletes":deletes,"pins":pins}

def storage_health():
    with _db() as con:
        active=con.execute("SELECT COUNT(*),COALESCE(SUM(size),0) FROM files WHERE deleted=0").fetchone()
        trashed=con.execute("SELECT COUNT(*),COALESCE(SUM(size),0) FROM files WHERE deleted=1").fetchone()
        history=con.execute("SELECT COUNT(*) FROM versions").fetchone()[0]
        unresolved=con.execute("SELECT COUNT(*) FROM pending").fetchone()[0]
    def directory_bytes(path):
        return sum(p.stat().st_size for p in path.rglob("*")
                   if p.is_file() and not p.is_symlink()) if path.exists() else 0
    return {"activeFiles":active[0],"activeBytes":active[1],
            "trashFiles":trashed[0],"trashBytes":trashed[1],
            "historyRevisions":history,
            "versionStorageBytes":directory_bytes(VERSIONS),
            "pendingIdentity":unresolved}

def source_missing(row):
    """Check current canonical bytes, not just the catalogue's deletion flag."""
    if row["deleted"]:
        return True
    try:
        return not _path(row["path"]).is_file()
    except (ValueError, OSError):
        return True


def listing(folder="",query="",deleted=False):
    reconcile()
    folder=_rel(folder,allow_root=True)
    with _db() as con:
        rows=con.execute("SELECT * FROM files WHERE deleted=? ORDER BY path",(int(deleted),)).fetchall()
        if query:
            q=query.lower()
            matched={x[0] for x in con.execute("SELECT file_id FROM tags WHERE lower(tag) LIKE ?",("%"+q+"%",))}
            try:
                matched.update(x[0] for x in con.execute("SELECT file_id FROM search WHERE search MATCH ?",(query,)))
            except sqlite3.OperationalError:pass
            rows=[r for r in rows if q in r["path"].lower() or r["id"] in matched]
        elif folder:
            rows=[r for r in rows if r["path"].startswith(folder.rstrip("/")+"/")]
        result=[]
        for r in rows:
            d=dict(r)
            retired=con.execute("SELECT original_path FROM retired_paths WHERE file_id=?",(r["id"],)).fetchone()
            if retired: d["path"]=retired["original_path"]
            d["missing"]=source_missing(r)
            d["name"]=Path(d["path"]).name
            doc=con.execute("SELECT * FROM documents WHERE file_id=?",(r['id'],)).fetchone()
            d['displayName']=doc['display_name'] if doc else _business_identity(d['name'])[0]
            d['businessVersion']=doc['business_version'] if doc else _business_identity(d['name'])[1]
            d["tags"]=[x[0] for x in con.execute("SELECT tag FROM tags WHERE file_id=? ORDER BY tag",(r["id"],))]
            d["links"]=[dict(x) for x in con.execute(
              "SELECT target_type,target_id,relation FROM links WHERE file_id=?",(r["id"],))]
            result.append(d)
        folders=[]
        if not deleted and not query:
            root=LIBRARY if not folder else _path(folder)
            if root.is_dir():
                folders=[{"name":p.name,"path":p.relative_to(LIBRARY).as_posix()} for p in
                         sorted(root.iterdir()) if p.is_dir() and not p.is_symlink() and not p.name.startswith(".")]
        pending=[dict(x) for x in con.execute("SELECT * FROM pending ORDER BY at")]
        shortcuts=[]
        if folder and not query and not deleted:
            shortcuts=[dict(x) for x in con.execute("""SELECT s.id,s.folder,s.file_id,
                 f.path,f.deleted,f.revision FROM shortcuts s
                 JOIN files f ON f.id=s.file_id WHERE s.folder=? ORDER BY f.path""",(folder,))]
        return {"files":result,"folders":folders,"shortcuts":shortcuts,"pending":pending,"root":folder}

def linked_context(target_type,target_id):
    """Find File Hub files referenced by a project or Work Hub work item."""
    if target_type not in ("project","workstream","initiative","knowledge_collection","topic","material","action","task","campaign","note-page"):
        raise ValueError("Invalid target type")
    if not isinstance(target_id,str) or not re.fullmatch(r"[\w:.-]{1,120}",target_id):
        raise ValueError("Invalid target ID")
    reconcile()
    with _db() as con:
        return [dict(r, missing=source_missing(r)) for r in con.execute(
           """SELECT f.*,l.relation AS link_relation FROM files f JOIN links l ON l.file_id=f.id
              WHERE l.target_type=? AND l.target_id=? ORDER BY f.path""",
           (target_type,target_id))]

def lookup_legacy_source(source):
    """Optional private legacy source resolver (not included in InnerSource)."""
    extension = _local_legacy_extension()
    if extension is None:
        raise Missing("Legacy source mapping is not configured in this clean Work clone")
    return extension.lookup_legacy_source(source, sys.modules[__name__])


def details(fid):
    reconcile()
    with _db() as con:
        row=_file(fid,con)
        out=dict(row)
        retired=con.execute('SELECT original_path FROM retired_paths WHERE file_id=?',(fid,)).fetchone()
        if retired: out['path']=retired['original_path']
        out['missing']=source_missing(row)
        out['name']=Path(out['path']).name
        doc=con.execute('SELECT * FROM documents WHERE file_id=?',(fid,)).fetchone()
        out['displayName']=doc['display_name'] if doc else _business_identity(out['name'])[0]
        out['businessVersion']=doc['business_version'] if doc else _business_identity(out['name'])[1]
        out['lastUploadedName']=doc['last_uploaded_name'] if doc else None
        out['documentVersions']=[dict(v) for v in con.execute(
            'SELECT * FROM document_versions WHERE file_id=? ORDER BY revision DESC',(fid,))]
        out["versions"]=[dict(x) for x in con.execute(
            "SELECT * FROM versions WHERE file_id=? ORDER BY revision DESC",(fid,))]
        out["links"]=[dict(x) for x in con.execute("SELECT * FROM links WHERE file_id=?",(fid,))]
        out["tags"]=[x[0] for x in con.execute("SELECT tag FROM tags WHERE file_id=? ORDER BY tag",(fid,))]
        out["audit"]=[dict(x) for x in con.execute(
            "SELECT * FROM audit WHERE file_id=? ORDER BY at DESC LIMIT 30",(fid,))]
        return out

def extracted_text(fid):
    """Read locally indexed plain text for PDF / Office / all supported files."""
    with _db() as con:
        row=_file(fid,con)
        if source_missing(row):raise Missing("Original file unavailable")
        try:
            found=con.execute("SELECT body FROM search WHERE file_id=?",(fid,)).fetchone()
        except sqlite3.OperationalError:
            return {"text":"","status":"unavailable","reason":"Full-text index not installed"}
        text=found[0] if found else ""
        return {"text":text[:350_000],"status":"extracted" if text else "unavailable",
                "format":Path(row["path"]).suffix.lower(),"revision":row["revision"]}

def content(fid,revision=None):
    with _db() as con:
        row=_file(fid,con)
        if revision is None:
            if row["deleted"]:raise Missing("File in trash")
            path=_path(row["path"])
            if not path.is_file():raise Missing("File unavailable")
        else:
            if int(revision)==row["revision"] and not row["deleted"]:
                # An explicit revision is an immutable snapshot, not mutable native bytes.
                path=_blob(row["sha"])
                if not path.is_file():raise Missing("File unavailable")
            else:
                v=con.execute("SELECT * FROM versions WHERE file_id=? AND revision=?",
                              (fid,int(revision))).fetchone()
                if not v:raise Missing("Version unavailable")
                path=_blob(v["sha"])
        return path,Path(row["path"]).name

def _safe_parent(rel):
    path=_path(rel)
    if path.exists() and not path.is_dir():raise Conflict("Folder is a file")
    if not path.exists():raise Missing("Target folder not found")
    return path

def register_work_media(media_id, file_name, raw, material_id=None):
    """Import Work Hub attachment into the canonical File Hub, preserving mediaId."""
    if not re.fullmatch(r"whm-[a-f0-9]{32}",media_id):
        raise ValueError("Invalid media ID")
    if not isinstance(raw,bytes) or not raw or len(raw)>20_000_000:
        raise ValueError("Invalid attachment bytes")
    if not isinstance(file_name,str) or not file_name or len(file_name)>180:
        raise ValueError("Invalid attachment filename")
    ext=Path(file_name).suffix.lower()
    if not re.fullmatch(r"\.[a-z0-9]{1,12}",ext):
        raise ValueError("Invalid extension")
    digest=hashlib.sha256(raw).hexdigest()
    folder="General/Work Hub Attachments"
    with _lock:
        _init()
        target=_path(folder)
        target.mkdir(exist_ok=True)
        with _db() as con:
            alias=con.execute("SELECT * FROM media_aliases WHERE media_id=?",(media_id,)).fetchone()
            if alias:
                if alias["sha"]!=digest:raise Conflict("Work Hub media hash mismatch")
                row=_file(alias["file_id"],con)
                if row["deleted"] or row["sha"]!=digest or _sha(_path(row["path"]))!=digest:
                    raise Conflict("Canonical Work Hub attachment unavailable")
                fid=alias["file_id"]
            else:
                rel=folder+"/"+media_id+ext
                dest=_path(rel)
                if dest.exists():
                    if _sha(dest)!=digest:raise Conflict("Work Hub target collision")
                    row=con.execute("SELECT id FROM files WHERE path=? AND deleted=0",(rel,)).fetchone()
                    fid=row["id"] if row else _add(con,rel,dest,"work-hub-recovery")
                else:
                    with tempfile.NamedTemporaryFile(dir=target,delete=False) as tmp:
                        staging=Path(tmp.name)
                        tmp.write(raw);tmp.flush();os.fsync(tmp.fileno())
                    try:
                        os.link(staging,dest)
                    except FileExistsError:
                        if _sha(dest)!=digest:raise Conflict("Work Hub target collision")
                    finally:staging.unlink(missing_ok=True)
                    fid=_add(con,rel,dest,"work-hub-media")
                con.execute("INSERT INTO media_aliases VALUES(?,?,?,?,?,?)",
                            (media_id,fid,material_id,digest,file_name,time.time()))
                _audit(con,fid,"work-hub-media-registered",
                       {"mediaId":media_id,"materialId":material_id})
            if material_id:
                con.execute("UPDATE media_aliases SET material_id=? WHERE media_id=?",
                            (material_id,media_id))
                con.execute("INSERT OR IGNORE INTO links VALUES(?,?,?,?)",
                            (fid,"material",material_id,"attachment"))
            return {"fileId":fid,"mediaId":media_id,"sha256":digest,"fileName":file_name}

def work_media_alias(media_id):
    if not re.fullmatch(r"whm-[a-f0-9]{32}",media_id):
        raise ValueError("Invalid media ID")
    with _db() as con:
        row=con.execute("SELECT * FROM media_aliases WHERE media_id=?",(media_id,)).fetchone()
        return dict(row) if row else None

def work_media_bytes(media_id):
    alias=work_media_alias(media_id)
    if not alias:return None
    path,_=content(alias["file_id"])
    raw=path.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=alias["sha"]:
        raise Conflict("Work Hub canonical checksum mismatch")
    return raw

def work_media_aliases():
    with _db() as con:
        return [dict(row) for row in con.execute("SELECT * FROM media_aliases ORDER BY media_id")]

def folder_create(path):
    rel=_rel(path)
    if len(rel.split("/"))==1:raise Conflict("Collection exists")
    with _lock:
        parent=_safe_parent(rel.rsplit("/",1)[0])
        dst=_path(rel)
        if dst.exists():raise Conflict("Folder exists")
        dst.mkdir()
    return {"path":rel}

def _update(fid,raw,revision,source="web",uploaded_name=None):
    with _lock:
        with _db() as con:
            row=_file(fid,con)
            if row["revision"]!=revision:raise Conflict("Revision changed: reload before saving")
            if row["deleted"]:raise Conflict("File in trash")
            if uploaded_name and Path(uploaded_name).suffix.lower()!=Path(row['path']).suffix.lower():
                raise Conflict('New version must use the same file extension')
            path=_path(row["path"])
            stable_name=_business_identity(uploaded_name)[0] if uploaded_name else None
            old_name=Path(row['path']).name
            canonical_name=_business_identity(old_name)[0]
            normalize=(bool(stable_name) and stable_name.casefold()==canonical_name.casefold()
                       and old_name!=stable_name)
            renamed_path=path.with_name(stable_name) if normalize else path
            if normalize and renamed_path.exists():
                raise Conflict('Stable document filename already exists; resolve the path collision first')
            if _sha(path)!=row["sha"]:raise Conflict("File changed on disk")
            incoming_sha=hashlib.sha256(raw).hexdigest()
            if incoming_sha==row['sha']:
                result=dict(row);result['unchanged']=True
                return result
            if len(_versions(con,fid))>=MAX_HISTORY:
                raise Conflict("Historical version limit reached; review versions before saving")
            _preserve(path,row["sha"])
            with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as tmp:
                name=tmp.name
                tmp.write(raw);tmp.flush();os.fsync(tmp.fileno())
            try:os.replace(name,path)
            finally:Path(name).unlink(missing_ok=True)
            _record_changed(con,row,path,source)
            if uploaded_name:
                current=con.execute('SELECT * FROM documents WHERE file_id=?',(fid,)).fetchone()
                display,new_business=_business_identity(uploaded_name)
                old_business=(current['business_version'] if current else
                              _business_identity(Path(row['path']).name)[1])
                con.execute('INSERT OR IGNORE INTO document_versions VALUES(?,?,?)',
                            (fid,row['revision'],old_business))
                con.execute('INSERT OR REPLACE INTO documents VALUES(?,?,?,?,?)',
                            (fid,display,new_business,uploaded_name,time.time()))
                con.execute('INSERT OR REPLACE INTO document_versions VALUES(?,?,?)',
                            (fid,row['revision']+1,new_business))
                _audit(con,fid,'business-version-upgraded',{'from':old_business,'to':new_business,
                    'uploadedName':uploaded_name,'displayName':display})
                if normalize:
                    new_rel=renamed_path.relative_to(LIBRARY).as_posix()
                    os.replace(path,renamed_path)
                    try:
                        con.execute('UPDATE files SET path=? WHERE id=?',(new_rel,fid))
                        _audit(con,fid,'canonical-name-normalized',{'from':row['path'],'to':new_rel})
                        _index(con,fid,renamed_path,row['revision']+1)
                    except BaseException:
                        os.replace(renamed_path,path)
                        raise
            return dict(_file(fid,con))

def edit(fid,revision,text):
    path,_=content(fid)
    if path.suffix.lower() not in (".md",".txt",".html",".json",".csv"):
        raise ValueError("Only text files can be edited in the browser")
    raw=text.encode("utf-8")
    if len(raw)>MAX_FILE:raise ValueError("File too large")
    return _update(fid,raw,int(revision),"web")

def _release_retired_path(con,row):
    """Retire only deleted catalog identities; never touch active or physical bytes."""
    if not row["deleted"]:raise Conflict("Active catalog identity cannot be retired")
    old=row["path"]
    if old.startswith("General/.retired/"):return
    con.execute("INSERT OR IGNORE INTO retired_paths VALUES(?,?)",(row["id"],old))
    con.execute("UPDATE files SET path=? WHERE id=?",("General/.retired/"+row["id"]+"/"+Path(old).name,row["id"]))
    _audit(con,row["id"],"retired-path-released",{"path":old})

def _upload_collision(con,rel,dest,digest):
    row=con.execute("SELECT * FROM files WHERE path=? AND deleted=0",(rel,)).fetchone()
    if dest.exists():
        identical=dest.is_file() and _sha(dest)==digest
        verified=bool(identical and row and row["sha"]==digest)
        raise Conflict("Identical file already exists; link the existing file" if verified else "Target filename already exists; choose a different name",
            code="identical_content" if verified else "filename_exists",
            details={"name":dest.name,"folder":str(Path(rel).parent),"fileId":row["id"] if row else None,
                     "identical":identical,"canReuse":verified})
    if row:
        raise Conflict("Active catalog record has a missing original; resolve its identity before reusing this name",
                       code="source_missing",details={"name":dest.name,"fileId":row["id"]})

def upload(folder,name,raw,as_version=None,revision=None,*,operation_id=None,reuse=False):
    if len(raw)>MAX_FILE:raise ValueError("File too large")
    if not name or name in (".","..") or "/" in name or "\\" in name or ":" in name or name.startswith("."):
        raise ValueError("Invalid filename")
    if as_version:return _update(as_version,raw,int(revision),"upload-revision",uploaded_name=name)
    op=operation_id or uuid.uuid4().hex
    if not re.fullmatch(r"[a-zA-Z0-9_-]{8,80}",op):raise ValueError("Invalid upload operation ID")
    digest=hashlib.sha256(raw).hexdigest()
    with _lock:
        parent=_safe_parent(folder)
        dest=parent/name
        rel=dest.relative_to(LIBRARY).as_posix()
        _path(rel)
        stage=parent/(".kbw-upload-"+op)
        with _db() as con:
            prior=con.execute("SELECT * FROM file_upload_operations WHERE operation_id=?",(op,)).fetchone()
            if prior:
                if prior["path"]!=rel or prior["sha"]!=digest:raise Conflict("Upload operation replay differs",code="operation_conflict")
                if prior["state"]=="complete":
                    row=_file(prior["file_id"],con)
                    if row["deleted"] or row["path"]!=rel or row["sha"]!=digest or not dest.is_file() or _sha(dest)!=digest:
                        raise Conflict("Previously uploaded file changed",code="operation_conflict")
                    if stage.is_file() and not stage.is_symlink() and os.path.samefile(stage,dest):stage.unlink()
                    return {"id":row["id"],"name":name,"operationId":op,"replayed":True}
            else:
                if reuse:
                    row=con.execute("SELECT * FROM files WHERE path=? AND deleted=0",(rel,)).fetchone()
                    if not row or not dest.is_file() or row["sha"]!=digest or _sha(dest)!=digest:
                        raise Conflict("Existing file no longer matches upload",code="operation_conflict")
                    con.execute("INSERT INTO file_upload_operations VALUES(?,?,?,?,?,?,?)",
                                (op,rel,digest,stage.name,"complete",row["id"],time.time()))
                    return {"id":row["id"],"name":name,"reused":True,"operationId":op}
                pending=con.execute("SELECT operation_id FROM file_upload_operations WHERE path=? AND state!='complete'",(rel,)).fetchone()
                if pending:raise Conflict("Previous upload requires recovery",code="operation_recovery_required",details={"operationId":pending["operation_id"]})
                _upload_collision(con,rel,dest,digest)
                # Persist intent before creating or publishing bytes.
                con.execute("INSERT INTO file_upload_operations VALUES(?,?,?,?,?,?,?)",
                            (op,rel,digest,stage.name,"intent",None,time.time()))
        if stage.is_symlink():raise Conflict("Unsafe upload staging path")
        if not stage.exists():
            if dest.exists():raise Conflict("Upload destination changed",code="filename_exists")
            with stage.open("xb") as tmp:
                tmp.write(raw);tmp.flush();os.fsync(tmp.fileno())
        if not stage.is_file() or _sha(stage)!=digest:
            raise Conflict("Upload staging requires recovery; bytes preserved",code="operation_recovery_required")
        if not dest.exists():
            with _db() as con:
                if con.execute("SELECT 1 FROM files WHERE path=? AND deleted=0",(rel,)).fetchone():
                    raise Conflict("An active identity now owns this path; staged bytes retained",code="operation_recovery_required")
            try:os.link(stage,dest)
            except FileExistsError:raise Conflict("Target filename already exists",code="filename_exists")
        if not dest.is_file() or dest.is_symlink() or not os.path.samefile(stage,dest) or _sha(dest)!=digest:
            raise Conflict("Upload destination changed; staged bytes preserved",code="operation_recovery_required")
        # Catalog commit and operation completion share one transaction.
        with _db() as con:
            row=con.execute("SELECT * FROM files WHERE path=?",(rel,)).fetchone()
            if row:
                if not row["deleted"]:raise Conflict("Active catalog path requires review",code="operation_recovery_required")
                _release_retired_path(con,row)
            fid=_add(con,rel,dest,"upload")
            con.execute("UPDATE file_upload_operations SET state='complete',file_id=? WHERE operation_id=?",(fid,op))
        if stage.is_file() and os.path.samefile(stage,dest):stage.unlink()
        return {"id":fid,"name":name,"operationId":op}

def move(fid,target,revision,copy=False):
    target=_rel(target)
    with _lock:
        with _db() as con:
            row=_file(fid,con)
            if row["deleted"] or row["revision"]!=int(revision):raise Conflict("Revision conflict")
            src=_path(row["path"]);dst=_path(target)
            _safe_parent(str(Path(target).parent).replace("\\","/"))
            if dst.exists():raise Conflict("Name already exists")
            if _sha(src)!=row["sha"]:raise Conflict("File modified externally")
            if copy:
                shutil.copy2(src,dst)
                return {"id":_add(con,target,dst,"copy")}
            os.replace(src,dst)
            size,mtime,inode=_stat(dst)
            con.execute("UPDATE files SET path=?,mtime_ns=?,inode=?,updated=? WHERE id=?",
                        (target,mtime,inode,time.time(),fid))
            _audit(con,fid,"move",{"from":row["path"],"to":target})
            _index(con,fid,dst,row["revision"])
            return {"id":fid}

def lifecycle(fid,revision,operation,confirm=False):
    if operation not in ("trash","restore","purge"):raise ValueError("Unknown operation")
    with _lock:
        with _db() as con:
            row=_file(fid,con)
            if row["revision"]!=int(revision):raise Conflict("Revision conflict")
            links=con.execute("SELECT COUNT(*) FROM links WHERE file_id=?",(fid,)).fetchone()[0]
            notes=con.execute("SELECT 1 FROM links WHERE file_id=? AND target_type='note-page' LIMIT 1",(fid,)).fetchone()
            pinned=con.execute("SELECT 1 FROM note_page_version_pins WHERE file_id=? LIMIT 1",(fid,)).fetchone()
            resource_pin=con.execute("SELECT 1 FROM resource_version_pins WHERE file_id=? LIMIT 1",(fid,)).fetchone()
            link_pin=con.execute("SELECT 1 FROM file_revision_link_pins WHERE file_id=? LIMIT 1",(fid,)).fetchone()
            if notes or pinned or resource_pin or link_pin:raise Conflict("File is referenced by a Notes Page or pinned history; unlink safely first")
            if operation=="trash":
                if row["deleted"]:raise Conflict("Already trashed")
                if links and not confirm:raise Conflict(f"File has {links} links; confirm affected links")
                src=_path(row["path"])
                dst=TRASH/(fid+".bin")
                if dst.exists():raise Conflict("Trash entry exists")
                if _sha(src)!=row["sha"]:raise Conflict("File changed externally")
                os.replace(src,dst)
                con.execute("UPDATE files SET deleted=1,revision=revision+1,updated=? WHERE id=?",
                            (time.time(),fid))
                _release_retired_path(con,_file(fid,con))
            elif operation=="restore":
                if row["deleted"]!=1:raise Conflict("Not a recoverable trash entry")
                retired=con.execute("SELECT original_path FROM retired_paths WHERE file_id=?",(fid,)).fetchone()
                original=retired["original_path"] if retired else row["path"]
                dst=_path(original);_safe_parent(str(Path(original).parent))
                if dst.exists():raise Conflict("Original path occupied")
                os.replace(TRASH/(fid+".bin"),dst)
                size,mtime,inode=_stat(dst)
                con.execute("UPDATE files SET path=?,deleted=0,mtime_ns=?,inode=?,revision=revision+1,updated=? WHERE id=?",
                            (original,mtime,inode,time.time(),fid))
                con.execute("DELETE FROM retired_paths WHERE file_id=?",(fid,))
            else:
                if not row["deleted"] or not confirm:raise Conflict("Purge requires explicit confirmation")
                (TRASH/(fid+".bin")).unlink(missing_ok=True)
                con.execute("DELETE FROM links WHERE file_id=?",(fid,))
                con.execute("DELETE FROM tags WHERE file_id=?",(fid,))
                con.execute("DELETE FROM shortcuts WHERE file_id=?",(fid,))
                con.execute("DELETE FROM media_aliases WHERE file_id=?",(fid,))
                con.execute("DELETE FROM versions WHERE file_id=?",(fid,))
                con.execute("DELETE FROM retired_paths WHERE file_id=?",(fid,))
                con.execute("DELETE FROM files WHERE id=?",(fid,))
                try:con.execute("DELETE FROM search WHERE file_id=?",(fid,))
                except sqlite3.OperationalError:pass
            _audit(con,fid,operation,{"links":links})
            return {"operation":operation,"id":fid}

def _delete_source_tx(con,fid,revision,missing_only,legacy_materials,delete_op,moved,*,preflight=False):
    import work_hub_store as store
    import work_hub_nodes as nodes
    row=con.execute("SELECT * FROM file_catalog.files WHERE id=?",(fid,)).fetchone()
    if row and row["revision"]!=revision:
        raise Conflict("File changed; refresh and try again")
    if not row and not missing_only:
        raise Missing("File catalogue entry missing; use cleanup missing references")
    def exists(table,schema="main"):
        return con.execute(f"SELECT 1 FROM {schema}.sqlite_master WHERE type='table' AND name=?",(table,)).fetchone()
    # Active Notes attachments and live Resource editors must be
    # detached via their own revision-aware editors, not SQL edits.
    if (con.execute("SELECT 1 FROM file_catalog.links WHERE file_id=? AND (target_type='note-page' OR relation='note-image')",(fid,)).fetchone()
        or (exists("work_note_v35_refs") and con.execute("SELECT 1 FROM work_note_v35_refs WHERE file_id=?",(fid,)).fetchone())
        or (exists("work_note_v35_staging") and con.execute("SELECT 1 FROM work_note_v35_staging WHERE file_id=? AND status='staged'",(fid,)).fetchone())
        or (exists("work_material_resources") and con.execute("SELECT 1 FROM work_material_resources WHERE file_id=?",(fid,)).fetchone())
        or con.execute("SELECT 1 FROM file_catalog.note_page_version_pins WHERE file_id=?",(fid,)).fetchone()
        or con.execute("SELECT 1 FROM file_catalog.resource_version_pins WHERE file_id=?",(fid,)).fetchone()
        or con.execute("SELECT 1 FROM file_catalog.material_version_pins WHERE file_id=?",(fid,)).fetchone()
        or con.execute("SELECT 1 FROM file_catalog.file_revision_link_pins WHERE file_id=?",(fid,)).fetchone()):
        raise Conflict("File is used by Notes, a living resource or pinned evidence. Remove those references safely first; nothing was deleted.")
    materials=[]
    aliases={r["media_id"] for r in con.execute("SELECT media_id FROM file_catalog.media_aliases WHERE file_id=?",(fid,))}
    for item in con.execute("SELECT * FROM records WHERE kind='material' AND deleted_at IS NULL"):
        data=json.loads(item["data"])
        if data.get("fileId")==fid or data.get("mediaId") in aliases or item["id"] in legacy_materials:
            materials.append(item)
    links=con.execute("SELECT * FROM file_catalog.links WHERE file_id=?",(fid,)).fetchall()
    if not row and not materials and not links:
        raise Missing("No remaining file or associations")
    if row and not row["deleted"]:
        src=_path(row["path"])
        if src.exists() and not src.is_file():
            raise Conflict("Canonical path is not a regular file")
        present=src.is_file()
        if missing_only and present:
            raise Conflict("Original file is present; refresh before deleting it")
        if not missing_only and not present:
            raise Conflict("Original file missing; refresh and choose cleanup missing references")
        if present and _sha(src)!=row["sha"]:
            raise Conflict("File changed externally; refresh and try again")
    else:
        present=False
        if not missing_only:
            raise Conflict("Original file already unavailable; choose cleanup missing references")
    if preflight:
        if present and (TRASH/(fid+".bin")).exists():raise Conflict("Trash entry already exists")
        refs=sorted((r["source_id"],r["target_id"],r["relation"]) for item in materials for r in con.execute("SELECT * FROM links WHERE target_id=?",(item["id"],)))
        owners=sorted({r[0] for r in refs}|{r["target_id"] for r in links})
        titles={r["id"]:r["title"] for r in con.execute("SELECT id,title FROM records WHERE deleted_at IS NULL") if r["id"] in owners}
        memberships=[dict(r) for r in con.execute("SELECT f.family_id,f.title,f.l1_id FROM document_family_members m JOIN document_families f ON f.family_id=m.family_id WHERE m.file_id=? ORDER BY f.family_id",(fid,))] if exists("document_family_members") else []
        fingerprint=hashlib.sha256(json.dumps([refs,sorted([tuple(r) for r in links]),memberships],sort_keys=True,default=str).encode()).hexdigest()
        return {"id":fid,"materials":len(materials),"links":len(links),"owners":owners,"ownerTitles":titles,"families":memberships,"sourcePresent":present,"fingerprint":fingerprint}
    owner_ids=set()
    for item in materials:
        mid=item["id"]
        for link_row in con.execute("SELECT source_id FROM links WHERE target_id=? AND relation='reference'",(mid,)).fetchall():
            owner=con.execute("SELECT * FROM records WHERE id=? AND deleted_at IS NULL",(link_row["source_id"],)).fetchone()
            if owner:
                nodes.remove_material_link_tx(con,store._serialize(owner),mid,actor=nodes.ACTOR,source="filehub:delete-source")
                owner_ids.add(owner["id"])
            else:
                con.execute("DELETE FROM links WHERE source_id=? AND target_id=? AND relation='reference'",(link_row["source_id"],mid))
        remaining=con.execute("SELECT * FROM records WHERE id=?",(mid,)).fetchone()
        if remaining and not remaining["deleted_at"]:
            store._lifecycle_tx(con,mid,remaining["revision"],"delete",nodes.ACTOR,"filehub:delete-source",blocking_children="active")
        con.execute("DELETE FROM links WHERE source_id=? OR target_id=?",(mid,mid))
        if exists("material_assoc_meta"):
            con.execute("DELETE FROM material_assoc_meta WHERE ref_kind='material' AND ref_id=?",(mid,))
    if exists("material_assoc_meta"):
        con.execute("DELETE FROM material_assoc_meta WHERE ref_kind='hub' AND ref_id=?",(fid,))
    con.execute("DELETE FROM file_catalog.links WHERE file_id=?",(fid,))
    con.execute("DELETE FROM file_catalog.shortcuts WHERE file_id=?",(fid,))
    con.execute("DELETE FROM file_catalog.media_aliases WHERE file_id=?",(fid,))
    if row:
        original=con.execute("SELECT original_path FROM file_catalog.retired_paths WHERE file_id=?",(fid,)).fetchone()
        original=original["original_path"] if original else row["path"]
        if present:
            dst=TRASH/(fid+".bin")
            if dst.exists(): raise Conflict("Trash entry already exists")
            os.replace(src,dst)
            moved.append((src,dst))
            if _sha(dst)!=row["sha"]:
                raise Conflict("Original changed during deletion; retry after refreshing")
        state=1 if (TRASH/(fid+".bin")).is_file() else 2
        con.execute("INSERT OR REPLACE INTO file_catalog.retired_paths VALUES(?,?)",(fid,original))
        # Release the canonical pathname so the same filename can be
        # added later as a new independent File ID.
        retired="General/.retired/"+fid+"/"+Path(original).name
        con.execute("UPDATE file_catalog.files SET path=?,deleted=?,revision=revision+1,updated=? WHERE id=?",(retired,state,time.time(),fid))
        con.execute("DELETE FROM file_catalog.pending WHERE path=?",(original,))
        if exists("search","file_catalog"):
            con.execute("DELETE FROM file_catalog.search WHERE file_id=?",(fid,))
    con.execute("INSERT INTO file_catalog.audit VALUES(?,?,?,?,?)",(uuid.uuid4().hex,fid,
        "cleanup-missing" if missing_only else "delete-source",
        json.dumps({"materials":len(materials),"links":len(links),"owners":sorted(owner_ids)},ensure_ascii=False),time.time()))
    if delete_op:
        con.execute("UPDATE file_catalog.file_delete_operations SET state='complete' WHERE operation_id=?",(delete_op,))
    return {"id":fid,"removedMaterials":len(materials),"removedLinks":len(links),"sourceMovedToTrash":present,"missingOnly":missing_only}

def delete_sources_and_links(items, *, confirm=False, path=None, preflight=False, family_id=None, family_revision=None, impact_token=None):
    """Validate all members first, then commit all catalog changes together.
    For multi-file writes use rollback journals on both attached databases.
    Durable per-file intents permit recovery of moves before the SQL commit.
    """
    import work_hub_store as store
    import work_hub_nodes as nodes
    if not isinstance(items,list) or not 1<=len(items)<=200:raise ValueError("Select 1–200 files")
    if not preflight and confirm is not True:raise Conflict("Explicit confirmation required to remove all associations")
    ids=set()
    for fid,revision,missing_only in items:
        if not isinstance(fid,str) or not re.fullmatch(r"file_[a-f0-9]{32}",fid) or fid in ids:raise ValueError("Invalid or duplicate File ID")
        ids.add(fid)
        if revision is not None and (type(revision) is not int or revision<1):raise ValueError("Invalid file revision")
    moved=[];ops={};legacy={fid:set() for fid in ids}
    with store._lock,_lock:
        if not preflight:reconcile()
        with contextlib.closing(_db()) as initial:
            if not preflight:
                for fid,revision,missing_only in items:
                    if missing_only:continue
                    candidate=initial.execute("SELECT * FROM files WHERE id=? AND deleted=0",(fid,)).fetchone()
                    if candidate and candidate["revision"]==revision:
                        op=uuid.uuid4().hex;ops[fid]=op
                        initial.execute("INSERT INTO file_delete_operations VALUES(?,?,?,?,?,?,?)",(op,fid,candidate["path"],candidate["sha"],revision,"intent",time.time()))
                initial.commit()
        with contextlib.closing(store._connection(path)) as reader:
            for item in reader.execute("SELECT id,data FROM records WHERE kind='material' AND deleted_at IS NULL"):
                data=json.loads(item["data"])
                if not data.get("fileId") and not data.get("mediaId") and data.get("src"):
                    fid=nodes._archived_material_source(data)
                    if fid in ids:legacy[fid].add(item["id"])
        with contextlib.closing(store._connection(path)) as con:
            con.execute("ATTACH DATABASE ? AS file_catalog",(str(DB),))
            # SQLite multi-database atomic commit requires non-WAL journals.
            # If another connection prevents switching, fail before any file move.
            if len(items)>1 and not preflight:
                # sqlite3 connections used by older read helpers can remain in
                # reference cycles after their context exits. Collect unreachable
                # connections before attempting exclusive journal-mode conversion.
                import gc
                gc.collect()
                try:
                    for db in ("main","file_catalog"):
                        mode=con.execute(f"PRAGMA {db}.journal_mode=DELETE").fetchone()[0]
                        if mode.lower()!="delete":raise Conflict("Cannot obtain safe multi-file transaction; retry when idle")
                        con.execute(f"PRAGMA {db}.synchronous=FULL")
                except sqlite3.OperationalError as exc:
                    raise Conflict("Cannot obtain safe multi-file transaction; retry when idle") from exc
            con.execute("BEGIN IMMEDIATE")
            try:
                if family_id:
                    f=con.execute("SELECT revision FROM document_families WHERE family_id=?",(family_id,)).fetchone()
                    if not f or f[0]!=family_revision:raise Conflict("Family changed; refresh")
                    active={r[0] for r in con.execute("""SELECT m.file_id FROM document_family_members m JOIN file_catalog.files f ON f.id=m.file_id WHERE m.family_id=? AND f.deleted=0""",(family_id,))}
                    if active!=ids:raise Conflict("Family members changed; refresh")
                impact=[_delete_source_tx(con,fid,rev,missing,legacy[fid],ops.get(fid),moved,preflight=True) for fid,rev,missing in items]
                if preflight:
                    con.rollback();return impact
                if family_id and impact_token!=hashlib.sha256(json.dumps(sorted((r["id"],r["fingerprint"]) for r in impact)).encode()).hexdigest():
                    raise Conflict("Family association impact changed; refresh")
                results=[_delete_source_tx(con,fid,rev,missing,legacy[fid],ops.get(fid),moved) for fid,rev,missing in items]
                if family_id:
                    con.execute("UPDATE document_families SET revision=revision+1 WHERE family_id=?",(family_id,))
                    con.execute("INSERT INTO family_audit VALUES(?,?,?,?,?)",(uuid.uuid4().hex,family_id,"trash-family",json.dumps({"files":sorted(ids)}),time.time()))
                con.commit()
            except BaseException:
                con.rollback()
                for src,dst in reversed(moved):
                    if dst.is_file() and not src.exists():
                        try:os.link(dst,src);dst.unlink()
                        except FileExistsError:pass
                raise
            return results

def delete_source_and_links(fid, revision, *, missing_only=False, confirm=False, path=None):
    return delete_sources_and_links([(fid,revision,missing_only)],confirm=confirm,path=path)[0]

def restore_source(fid,revision,*,name=None,independent=False,confirm=False,path=None):
    """Restore a trashed identity without recreating old associations or overwriting bytes."""
    import work_hub_store as store
    if confirm is not True:raise Conflict("Explicit confirmation required")
    if type(revision) is not int or revision<1:raise ValueError("Invalid Revision")
    with store._lock,_lock:
        recover_deletes()
        with contextlib.closing(_db()) as initial:
            row=_file(fid,initial)
            if row["deleted"]!=1 or row["revision"]!=revision:raise Conflict("Trash entry changed; refresh")
            retired=initial.execute("SELECT original_path FROM retired_paths WHERE file_id=?",(fid,)).fetchone()
            original=retired["original_path"] if retired else row["path"]
            if name is not None and (not isinstance(name,str) or not name or Path(name).name!=name or name.startswith(".") or any(c in name for c in "/\\:\x00")):
                raise ValueError("Invalid restore filename")
            rel=str(Path(original).with_name(name or Path(original).name))
            dst=_path(rel);_safe_parent(str(Path(rel).parent))
            trash=TRASH/(fid+".bin")
            if not trash.is_file() or trash.is_symlink() or _sha(trash)!=row["sha"]:raise Missing("Trash bytes unavailable")
            if dst.exists() or initial.execute("SELECT 1 FROM files WHERE path=? AND deleted=0",(rel,)).fetchone():
                raise Conflict("Restore target occupied; choose a different filename",code="filename_exists")
            op=uuid.uuid4().hex
            initial.execute("INSERT INTO file_delete_operations VALUES(?,?,?,?,?,?,?)",(op,fid,rel,row["sha"],revision,"restore_intent",time.time()))
            initial.commit()
        linked=False
        with contextlib.closing(store._connection(path)) as con:
            con.execute("ATTACH DATABASE ? AS file_catalog",(str(DB),))
            con.execute("BEGIN IMMEDIATE")
            try:
                row=con.execute("SELECT * FROM file_catalog.files WHERE id=?",(fid,)).fetchone()
                if not row or row["deleted"]!=1 or row["revision"]!=revision:raise Conflict("Trash entry changed")
                if con.execute("SELECT 1 FROM sqlite_master WHERE name='document_family_members'").fetchone():
                    memberships=con.execute("SELECT * FROM document_family_members WHERE file_id=?",(fid,)).fetchall()
                    for m in memberships:
                        collision=con.execute("""SELECT 1 FROM document_family_members m JOIN file_catalog.files f ON f.id=m.file_id
                            WHERE m.family_id=? AND m.normalized_version=? AND m.file_id!=? AND f.deleted=0""",(m["family_id"],m["normalized_version"],fid)).fetchone()
                        if collision and not independent:raise Conflict("Business version occupied; restore as independent",code="business_version_conflict")
                    if independent:
                        for m in memberships:
                            con.execute("DELETE FROM document_family_members WHERE l1_id=? AND file_id=?",(m["l1_id"],fid))
                            con.execute("INSERT OR IGNORE INTO document_family_exclusions VALUES(?,?)",(m["l1_id"],fid))
                            con.execute("UPDATE document_families SET revision=revision+1 WHERE family_id=?",(m["family_id"],))
                            con.execute("INSERT INTO family_audit VALUES(?,?,?,?,?)",(uuid.uuid4().hex,m["family_id"],"restore-independent",json.dumps(dict(m)),time.time()))
                occupied=con.execute("SELECT * FROM file_catalog.files WHERE path=? AND id!=?",(rel,fid)).fetchone()
                if occupied:raise Conflict("Restore catalog path occupied",code="filename_exists")
                try:os.link(trash,dst)
                except FileExistsError:raise Conflict("Restore target occupied",code="filename_exists")
                linked=True
                size,mtime,inode=_stat(dst)
                con.execute("UPDATE file_catalog.files SET path=?,deleted=0,mtime_ns=?,inode=?,revision=revision+1,updated=? WHERE id=?",(rel,mtime,inode,time.time(),fid))
                con.execute("DELETE FROM file_catalog.retired_paths WHERE file_id=?",(fid,))
                con.execute("INSERT INTO file_catalog.audit VALUES(?,?,?,?,?)",(uuid.uuid4().hex,fid,"restore-source",json.dumps({"path":rel,"independent":independent}),time.time()))
                con.execute("UPDATE file_catalog.file_delete_operations SET state='restore_committed' WHERE operation_id=?",(op,))
                con.commit()
            except BaseException:
                con.rollback()
                if linked and dst.is_file() and trash.is_file() and os.path.samefile(dst,trash):dst.unlink()
                raise
        recover_deletes()
        with _db() as h:_index(h,fid,dst,revision+1)
        return {"id":fid,"name":dst.name,"restored":True,"associationsRestored":False}

def shortcut(fid,folder,remove_id=None):
    with _lock:
        with _db() as con:
            if remove_id:
                match=con.execute("SELECT file_id FROM shortcuts WHERE id=?",(remove_id,)).fetchone()
                if not match:raise Missing("Shortcut not found")
                con.execute("DELETE FROM shortcuts WHERE id=?",(remove_id,))
                _audit(con,match["file_id"],"shortcut-removed",{"shortcut":remove_id})
                return {"removed":remove_id}
            _file(fid,con)
            folder=_rel(folder)
            _safe_parent(folder)
            sid="shortcut_"+uuid.uuid4().hex
            con.execute("INSERT OR IGNORE INTO shortcuts VALUES(?,?,?,?)",
                        (sid,fid,folder,time.time()))
            actual=con.execute("SELECT id FROM shortcuts WHERE file_id=? AND folder=?",
                               (fid,folder)).fetchone()[0]
            _audit(con,fid,"shortcut-created",{"folder":folder,"shortcut":actual})
            return {"shortcutId":actual,"fileId":fid,"folder":folder}

def link(fid,target_type,target_id,relation="related",remove=False):
    if target_type not in ("project","workstream","initiative","knowledge_collection","topic","material","action","task","campaign","note-page") or not re.fullmatch(r"[\w:.-]{1,120}",target_id):
        raise ValueError("Invalid relation target")
    with _lock:
        with _db() as con:
            _file(fid,con)
            if remove:con.execute("DELETE FROM links WHERE file_id=? AND target_type=? AND target_id=? AND relation=?",
                                  (fid,target_type,target_id,relation))
            else:con.execute("INSERT OR IGNORE INTO links VALUES(?,?,?,?)",
                             (fid,target_type,target_id,relation))
            _audit(con,fid,"unlink" if remove else "link",{"type":target_type,"target":target_id})
            return {"id":fid,"linked":not remove}

def pin_note_page_revision(fid,page_id,ref_id,revision):
    """Retain immutable File Hub evidence referenced by a Notes Page Revision.

    Pins are conservative: removing a current Page card never deletes historical pins.
    """
    if not re.fullmatch(r'np_[a-zA-Z0-9_-]{2,80}',page_id) or not re.fullmatch(r'ref_[a-zA-Z0-9_-]{8,64}',ref_id):
        raise ValueError('Invalid Page attachment identity')
    if type(revision) is not int or revision < 1:
        raise ValueError('Invalid pinned revision')
    # content() handles both current and historical revisions (may raise Missing).
    content(fid,revision)
    with _lock:
        with _db() as con:
            con.execute('INSERT OR IGNORE INTO note_page_version_pins VALUES(?,?,?,?,?)',
                        (fid,page_id,ref_id,revision,time.time()))
            con.execute('UPDATE versions SET locked=1 WHERE file_id=? AND revision=?',
                        (fid,revision))
            _audit(con,fid,'note-page-version-pin',{'pageId':page_id,'revision':revision})
    return {'fileId':fid,'pageId':page_id,'revision':revision}


def lock_version(fid,revision,locked):
    with _lock:
        with _db() as con:
            if not locked and (con.execute('SELECT 1 FROM material_version_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(revision))).fetchone()
                    or con.execute('SELECT 1 FROM note_page_version_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(revision))).fetchone()
                    or con.execute('SELECT 1 FROM resource_version_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(revision))).fetchone()
                    or con.execute('SELECT 1 FROM file_revision_link_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(revision))).fetchone()):
                raise Conflict('Cannot unlock a Revision referenced by pinned evidence')
            n=con.execute("UPDATE versions SET locked=? WHERE file_id=? AND revision=?",
                          (int(bool(locked)),fid,int(revision))).rowcount
            if not n:raise Missing("Version not found")
            _audit(con,fid,"version-lock",{"revision":revision,"locked":bool(locked)})
            return {"id":fid}



def resolve_pending(path,fid):
    """User-confirmed identity resolution; never conflate identical copies."""
    path=_rel(path)
    with _lock:
        with _db() as con:
            entry=con.execute("SELECT * FROM pending WHERE path=?",(path,)).fetchone()
            if not entry:raise Missing("No pending identity decision")
            try:candidates=json.loads(entry["candidates"])
            except (ValueError,TypeError):raise Conflict("Pending candidate list invalid")
            if fid not in candidates:raise Conflict("File is not a listed candidate")
            row=_file(fid,con)
            if _path(row["path"]).exists():raise Conflict("Original file still exists")
            target=_path(path)
            if not target.is_file():raise Missing("Target file missing")
            size,mtime,inode=_stat(target)
            if inode!=row["inode"] and _sha(target)!=row["sha"]:
                raise Conflict("File identity cannot be verified")
            con.execute("UPDATE files SET path=?,size=?,mtime_ns=?,inode=?,updated=? WHERE id=?",
                        (path,size,mtime,inode,time.time(),fid))
            con.execute("DELETE FROM pending WHERE path=?",(path,))
            _audit(con,fid,"manual-identity-resolution",{"from":row["path"],"to":path})
            _record_changed(con,_file(fid,con),target,"external-move")
            _index(con,fid,target,_file(fid,con)["revision"])
            return {"id":fid,"path":path}

def set_tags(fid,tags,expected_tags=None):
    if not isinstance(tags,list) or len(tags)>30 or not all(
        isinstance(t,str) and 1 <= len(t.strip()) <= 40 and t == t.strip() and
        not any(ord(c) < 32 or c in "/\\\\<>" for c in t) for t in tags):
        raise ValueError("Invalid tags")
    with _lock:
        with _db() as con:
            _file(fid,con)
            previous = [row[0] for row in con.execute("SELECT tag FROM tags WHERE file_id=? ORDER BY tag", (fid,))]
            if expected_tags is not None and (not isinstance(expected_tags, list) or
                 sorted(expected_tags) != previous):
                raise Conflict("Tags changed since last read; refresh before saving")
            normalized = sorted(dict.fromkeys(tags), key=str.casefold)
            con.execute("DELETE FROM tags WHERE file_id=?",(fid,))
            con.executemany("INSERT INTO tags VALUES(?,?)",[(fid,t) for t in normalized])
            _audit(con,fid,"tags-updated",{"before":previous,"after":normalized})
            return {"id":fid,"tags":normalized}

def rename_tag(old, new):
    """Audit-only global tag rename; no file bytes or Work associations change."""
    if not all(isinstance(t, str) and 1 <= len(t.strip()) <= 40 and t == t.strip() and
               not any(ord(c) < 32 or c in "/\\<>" for c in t) for t in (old, new)):
        raise ValueError("Invalid tag")
    with _lock:
        with _db() as con:
            ids = [r[0] for r in con.execute("SELECT file_id FROM tags WHERE tag=?", (old,))]
            if old == new:
                return {"from": old, "to": new, "affected": 0}
            if con.execute("SELECT 1 FROM tags WHERE tag=? LIMIT 1", (new,)).fetchone():
                raise Conflict("Target tag already exists; merge is not automatic")
            for fid in ids:
                con.execute("UPDATE tags SET tag=? WHERE file_id=? AND tag=?", (new, fid, old))
                _audit(con, fid, "tag-renamed", {"from": old, "to": new})
            return {"from": old, "to": new, "affected": len(ids)}


def pinned_material_version(fid, material_id):
    with _db() as con:
        row=con.execute('SELECT revision FROM material_version_pins WHERE file_id=? AND material_id=?',
                        (fid,material_id)).fetchone()
        return row['revision'] if row else None

def pin_material_version(fid,material_id,revision):
    """Pin explicit evidence Material identity. Never changes a Work Material record."""
    if not isinstance(material_id,str) or not re.fullmatch(r'[\w:.-]{1,120}',material_id):
        raise ValueError('Invalid Material ID')
    import work_hub_store
    try:
        material=work_hub_store.get_record(material_id)
    except work_hub_store.NotFound as exc:
        raise Missing('Material record not found') from exc
    if material.get('kind')!='material' or material.get('data',{}).get('fileId')!=fid:
        raise Conflict('Material does not directly reference this canonical File ID')
    with _lock:
        with _db() as con:
            row=_file(fid,con)
            if row['deleted']:raise Conflict('File in trash')
            if revision is None:
                con.execute('DELETE FROM material_version_pins WHERE file_id=? AND material_id=?',
                            (fid,material_id))
                _audit(con,fid,'material-version-unpinned',{'materialId':material_id})
                return {'fileId':fid,'materialId':material_id,'revision':None}
            rev=int(revision)
            history=con.execute('SELECT sha FROM versions WHERE file_id=? AND revision=?',
                                (fid,rev)).fetchone()
            if not history:raise Missing('Historical Revision unavailable for pin')
            if not _blob(history['sha']).is_file():raise Missing('Historical content is missing')
            con.execute('INSERT OR REPLACE INTO material_version_pins VALUES(?,?,?,?)',
                        (fid,material_id,rev,time.time()))
            con.execute('UPDATE versions SET locked=1 WHERE file_id=? AND revision=?',(fid,rev))
            _audit(con,fid,'material-version-pinned',{'materialId':material_id,'revision':rev})
            return {'fileId':fid,'materialId':material_id,'revision':rev}

def remove_version(fid,old_revision):
    """Manual pruning: locked snapshots are never removed."""
    with _lock:
        with _db() as con:
            row=_file(fid,con)
            v=con.execute("SELECT * FROM versions WHERE file_id=? AND revision=?",
                          (fid,int(old_revision))).fetchone()
            if not v:raise Missing("Historical version not found")
            if v["locked"]:raise Conflict("Unlock the historical version first")
            if (con.execute('SELECT 1 FROM material_version_pins WHERE file_id=? AND revision=? LIMIT 1',
                            (fid,int(old_revision))).fetchone() or
                con.execute('SELECT 1 FROM note_page_version_pins WHERE file_id=? AND revision=? LIMIT 1',
                            (fid,int(old_revision))).fetchone() or
                con.execute('SELECT 1 FROM resource_version_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(old_revision))).fetchone() or
                con.execute('SELECT 1 FROM file_revision_link_pins WHERE file_id=? AND revision=? LIMIT 1',(fid,int(old_revision))).fetchone()):
                raise Conflict('Historical Revision referenced by pinned evidence')
            con.execute("DELETE FROM versions WHERE file_id=? AND revision=?",(fid,int(old_revision)))
            _audit(con,fid,"version-pruned",{"revision":old_revision})
            return {"id":fid,"removedRevision":old_revision}

def restore_version(fid,old_revision,expected_revision):
    with _db() as con:
        v=con.execute("SELECT * FROM versions WHERE file_id=? AND revision=?",
                      (fid,int(old_revision))).fetchone()
        if not v:raise Missing("Historical version not found")
        p=_blob(v["sha"])
        if not p.is_file():raise Missing("Historical content unavailable")
        raw=p.read_bytes()
    return _update(fid,raw,int(expected_revision),"manual-restore")

def folder_move(source,target):
    src_rel=_rel(source);dst_rel=_rel(target)
    if src_rel in TOP or dst_rel in TOP:raise ValueError("Cannot rename library collection")
    if dst_rel.startswith(src_rel+"/"):raise Conflict("Cannot move folder into itself")
    with _lock:
        src=_path(src_rel);dst=_path(dst_rel)
        if not src.is_dir():raise Missing("Folder not found")
        _safe_parent(str(Path(dst_rel).parent))
        if dst.exists():raise Conflict("Target already exists")
        with _db() as con:
            rows=con.execute("SELECT * FROM files WHERE path LIKE ?",(src_rel+"/%",)).fetchall()
            updates=[(dst_rel+r["path"][len(src_rel):],r) for r in rows]
            for new,r in updates:
                clash=con.execute("SELECT id FROM files WHERE path=?",(new,)).fetchone()
                if clash:raise Conflict("File path collision")
            os.replace(src,dst)
            for new,r in updates:
                p=_path(new);size,mtime,inode=_stat(p)
                con.execute("UPDATE files SET path=?,size=?,mtime_ns=?,inode=?,updated=? WHERE id=?",
                            (new,size,mtime,inode,time.time(),r["id"]))
                _audit(con,r["id"],"folder-move",{"from":r["path"],"to":new})
                _index(con,r["id"],p,r["revision"])
        return {"from":src_rel,"to":dst_rel,"fileCount":len(rows)}

def migration_preview(project=None):
    """Private, explicit legacy import only; not part of the generic Work package."""
    extension = _local_legacy_extension()
    if extension is None:
        raise Missing("No legacy migration extension installed")
    return extension.migration_preview(project, sys.modules[__name__])


def migration_commit(expected):
    extension = _local_legacy_extension()
    if extension is None:
        raise Missing("No legacy migration extension installed")
    return extension.migration_commit(expected, sys.modules[__name__])


def start_watcher(interval=30):
    """Optional native notifications plus periodic reconciliation (no required dependency)."""
    stop=threading.Event();wake=threading.Event()
    observer=None
    _init()
    try:
        if os.environ.get("KBW_MATERIALS_V5_NATIVE_WATCHER","1")=="0":raise ImportError("Native watcher disabled")
        from watchdog.observers import Observer
        from watchdog.events import FileSystemEventHandler
        class Handler(FileSystemEventHandler):
            def on_any_event(self,event):
                if event.event_type in ("created","deleted","modified","moved","closed") and not Path(event.src_path).name.startswith("."):
                    wake.set()
        observer=Observer();observer.schedule(Handler(),str(LIBRARY),recursive=True);observer.start()
    except (ImportError,OSError,RuntimeError):
        if observer:
            try:observer.stop()
            except RuntimeError:pass
        observer=None
    def poll():
        try:
            while not stop.is_set():
                try:reconcile()
                except (OSError,sqlite3.DatabaseError,ValueError):pass
                deadline=time.monotonic()+interval
                while not stop.is_set() and time.monotonic()<deadline:
                    if wake.wait(min(1,max(0,deadline-time.monotonic()))):
                        wake.clear()
                        stop.wait(.6) # debounce native saves
                        break
        finally:
            if observer:
                observer.stop();observer.join(timeout=3)
    thread=threading.Thread(target=poll,name="KBFileHubWatcher",daemon=True)
    thread.start()
    return stop

def pin_revision_link(fid,revision,pin=True):
    if type(revision) is not int or revision<1:raise ValueError("Invalid Revision")
    with _lock,_db() as con:
        row=_file(fid,con)
        if pin:
            if row["deleted"]:raise Conflict("File in trash")
            v=con.execute("SELECT sha FROM versions WHERE file_id=? AND revision=?",(fid,revision)).fetchone()
            sha=row["sha"] if row["revision"]==revision else v["sha"] if v else None
            if not sha or not _blob(sha).is_file() or _sha(_blob(sha))!=sha:raise Missing("Exact Revision snapshot unavailable")
            con.execute("INSERT OR IGNORE INTO file_revision_link_pins VALUES(?,?,?)",(fid,revision,time.time()))
        else:con.execute("DELETE FROM file_revision_link_pins WHERE file_id=? AND revision=?",(fid,revision))
        _audit(con,fid,"revision-link-pin" if pin else "revision-link-unpin",{"revision":revision})
        return {"id":fid,"revision":revision,"pinned":pin}

def act(payload):
    a=payload.get("action")
    if a=="folder":return folder_create(payload["path"])
    if a=="move":return move(payload["id"],payload["path"],payload["revision"],payload.get("copy",False))
    if a=="edit":return edit(payload["id"],payload["revision"],payload["text"])
    if a in ("delete-source","cleanup-missing"):return delete_source_and_links(payload["id"],payload.get("revision"),missing_only=a=="cleanup-missing",confirm=payload.get("confirm",False))
    if a=="restore-source":return restore_source(payload["id"],payload["revision"],name=payload.get("name"),independent=payload.get("independent") is True,confirm=payload.get("confirm") is True)
    if a in ("trash","restore","purge"):return lifecycle(payload["id"],payload["revision"],a,payload.get("confirm",False))
    if a in ("link","unlink"):return link(payload["id"],payload["targetType"],payload["targetId"],
                                          relation=payload.get("relation","related"),remove=(a=="unlink"))
    if a=="lock":return lock_version(payload["id"],payload["revision"],payload["locked"])
    if a=="pin-material-version":return pin_material_version(payload["id"],payload["materialId"],payload.get("revision"))
    if a in ("pin-revision-link","unpin-revision-link"):
        if payload.get("confirm") is not True:raise Conflict("Explicit confirmation required")
        return pin_revision_link(payload["id"],payload["revision"],a=="pin-revision-link")
    if a=="tags":return set_tags(payload["id"],payload["tags"],payload.get("expectedTags"))
    if a=="rename-tag":return rename_tag(payload["from"],payload["to"])
    if a=="shortcut":return shortcut(payload["id"],payload["folder"])
    if a=="remove-shortcut":return shortcut("", "",remove_id=payload["shortcutId"])
    if a=="resolve-path":
        if payload.get("confirm") is not True:raise Conflict("Explicit confirmation required")
        return resolve_pending(payload["path"],payload["id"])
    if a=="prune-version":return remove_version(payload["id"],payload["revision"])
    if a=="restore-version":return restore_version(payload["id"],payload["version"],payload["revision"])
    if a=="folder-move":return folder_move(payload["from"],payload["to"])
    if a=="migration-commit":return migration_commit(payload["manifestSha256"])
    raise ValueError("Unknown action")
