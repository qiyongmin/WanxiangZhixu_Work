"""Additive V5 migration with exact legacy-row/byte verification and isolated dry run."""
from __future__ import annotations
import argparse
import contextlib
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
from unittest.mock import patch
import file_hub as hub
import work_material_families as family
import work_material_uploads as uploads
import work_backup

ROOT=Path(__file__).resolve().parents[1]
def rows(db):
    result={}
    with sqlite3.connect(db.as_uri()+"?mode=ro",uri=True) as con:
        for name, in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"):
            escaped='"'+name.replace('"','""')+'"'
            values=sorted(repr(tuple(r)) for r in con.execute("SELECT * FROM "+escaped))
            digest=hashlib.sha256("\n".join(values).encode()).hexdigest()
            result[name]=(len(values),digest)
        if con.execute("PRAGMA integrity_check").fetchone()[0]!="ok":raise RuntimeError("SQLite integrity check failed")
    return result

def manifest(root):
    result={}
    for folder in ("library","content/file-hub/versions","content/file-hub/trash"):
        for p in (root/folder).rglob("*"):
            if p.is_file() and not p.is_symlink():result[p.relative_to(root).as_posix()]=hub._sha(p)
    return result

def migrate(root):
    root=Path(root).resolve()
    if not (root/"WORKSPACE_KIND").is_file() or (root/"WORKSPACE_KIND").read_text().strip()!="KB_WORK_STANDALONE_V1":
        raise RuntimeError("Not a Work-only instance")
    work=root/"content/work-hub/work.sqlite3"
    catalog=root/"content/file-hub/catalog.sqlite3"
    before={db:rows(db) for db in (work,catalog)}
    bytes_before=manifest(root)
    with sqlite3.connect(work) as con:
        family.schema(con);uploads.schema(con)
    data=catalog.parent
    with patch.multiple(hub,LIBRARY=root/"library",DATA=data,DB=catalog,VERSIONS=data/"versions",TRASH=data/"trash"):
        with contextlib.closing(hub._db()) as con:con.commit()
        issues=hub.integrity_report()
    after={db:rows(db) for db in (work,catalog)}
    if any(after[db].get(table)!=value for db in before for table,value in before[db].items()):
        raise RuntimeError("Legacy row mismatch; stop deployment")
    if manifest(root)!=bytes_before:raise RuntimeError("Original/history byte mismatch; stop deployment")
    return {"verified":True,"legacyTables":sum(len(x) for x in before.values()),
            "legacyRows":sum(v[0] for x in before.values() for v in x.values()),
            "filesVerified":len(bytes_before),"missingOriginals":len(issues["missing"]),
            "newTables":sum(len(after[db])-len(before[db]) for db in before)}

def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("--dry-run",type=Path)
    parser.add_argument("--apply",action="store_true")
    args=parser.parse_args()
    if bool(args.dry_run)==args.apply:parser.error("Choose --dry-run BACKUP or --apply on stopped local Work")
    if args.dry_run:
        with tempfile.TemporaryDirectory(prefix="kbw-v50-migration-") as tmp:
            dst=Path(tmp)/"restored"
            restored=work_backup.restore(args.dry_run,dst)
            result=migrate(dst)
            result.update({"dryRun":True,"restoredFiles":restored["fileCount"]})
    else:
        # Guard against migrating while the application accepts writes.
        import socket
        with socket.socket() as sock:
            if sock.connect_ex(("127.0.0.1",8001))==0:raise RuntimeError("Stop local Work 8001 before applying")
        result=migrate(ROOT);result["dryRun"]=False
    print(json.dumps(result,indent=2))
if __name__=="__main__":main()
