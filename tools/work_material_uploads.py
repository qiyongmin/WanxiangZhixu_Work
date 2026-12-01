"""Durable Material association outbox for opted-in V5 uploads.

The canonical File Hub commit is independent of the Work DB transaction.
An explicit intent binds the operation, node, target and bytes; replay can
finish only the exact authorized association. No content replacement.
"""
from __future__ import annotations
import contextlib
import re
import hashlib
import time
import sqlite3
from pathlib import Path
import file_hub as hub
import work_hub_nodes as nodes
import work_material_storage as storage
import work_hub_store as store
import work_hub_sections as sections

def schema(con):
    con.execute("""CREATE TABLE IF NOT EXISTS material_upload_operations(
      operation_id TEXT PRIMARY KEY,node_id TEXT NOT NULL,l1_id TEXT NOT NULL,
      target_path TEXT NOT NULL,sha TEXT NOT NULL,file_id TEXT,material_id TEXT,
      state TEXT NOT NULL,created REAL NOT NULL)""")

def begin(node,folder,name,raw,op,path=None):
    if not isinstance(op,str) or not re.fullmatch(r"[a-zA-Z0-9_-]{8,80}",op):
        raise hub.Conflict("Valid upload operation ID required",code="invalid_operation")
    if not name or Path(name).name!=name or name.startswith(".") or any(c in name for c in "/\\:\x00"):
        raise ValueError("Invalid filename")
    target=hub._rel(folder+"/"+name);hub._path(target)
    digest=hashlib.sha256(raw).hexdigest()
    with nodes._writer(path) as con:
        schema(con)
        owner=storage._owner(con,node)["id"]
        record=nodes._row_or_404(con,node)
        if record["archived_at"] or record["kind"] not in sections.TREE_KINDS:
            raise hub.Conflict("Work item is not editable")
        prior=con.execute("SELECT * FROM material_upload_operations WHERE operation_id=?",(op,)).fetchone()
        if prior:
            if (prior["node_id"],prior["l1_id"],prior["target_path"],prior["sha"])!=(node,owner,target,digest):
                raise hub.Conflict("Upload operation belongs to a different work item or file",code="operation_conflict")
            return dict(prior)
        con.execute("INSERT INTO material_upload_operations VALUES(?,?,?,?,?,NULL,NULL,'intent',?)",
                    (op,node,owner,target,digest,time.time()))
    return {"state":"intent"}

def _direct(con,node,fid):
    for row in con.execute("""SELECT m.id,m.data FROM links l JOIN records m ON m.id=l.target_id
       WHERE l.source_id=? AND l.relation='reference' AND m.kind='material' AND m.deleted_at IS NULL""",(node,)):
        if nodes._loads(row["data"]).get("fileId")==fid:return row["id"]
    return None

def finish(op,fid=None,path=None):
    with nodes._writer(path) as con,hub._lock:
        schema(con)
        row=con.execute("SELECT * FROM material_upload_operations WHERE operation_id=?",(op,)).fetchone()
        if not row:raise hub.Conflict("Unknown association operation",code="operation_conflict")
        if row["state"]=="complete":
            if fid and fid!=row["file_id"]:raise hub.Conflict("Association replay differs",code="operation_conflict")
            return {"id":row["file_id"],"name":Path(row["target_path"]).name,"associated":True,"materialId":row["material_id"],"replayed":True}
        with contextlib.closing(hub._db()) as h:
            if not fid:
                known=h.execute("SELECT file_id FROM file_upload_operations WHERE operation_id=? AND state='complete'",(op,)).fetchone()
                if not known:return None
                fid=known["file_id"]
            file=hub._file(fid,h)
            if file["deleted"] or file["path"]!=row["target_path"] or file["sha"]!=row["sha"] or hub.source_missing(file) or hub._sha(hub._path(file["path"]))!=row["sha"]:
                raise hub.Conflict("Uploaded source changed; association requires review",code="operation_recovery_required")
        node=row["node_id"]
        record=nodes._row_or_404(con,node)
        if record["archived_at"] or storage._owner(con,node)["id"]!=row["l1_id"]:
            raise hub.Conflict("Work item moved or archived; uploaded bytes retained",code="operation_recovery_required")
        material=_direct(con,node,fid)
        if not material:
            material,_=nodes.add_material_tx(con,store._serialize(record),{"type":"file","fileId":fid,"title":Path(row["target_path"]).name},actor=nodes.ACTOR,source="shell:material-upload-v5")
        con.execute("UPDATE material_upload_operations SET file_id=?,material_id=?,state='complete' WHERE operation_id=?",(fid,material,op))
        return {"id":fid,"name":Path(row["target_path"]).name,"associated":True,"materialId":material,"node":nodes._dto(con,node)}

def recover(path=None,limit=30):
    with nodes._reader(path) as con:
        if not con.execute("SELECT 1 FROM sqlite_master WHERE name='material_upload_operations' AND type='table'").fetchone():return
        pending=[r[0] for r in con.execute("SELECT operation_id FROM material_upload_operations WHERE state='intent' ORDER BY created DESC LIMIT ?",(limit,))]
    for op in pending:
        try:finish(op,path=path)
        except (ValueError,OSError,sqlite3.Error):
            # Leave any uncertain intent and original bytes for explicit review.
            # Maintenance must never terminate due to one unavailable node.
            continue
