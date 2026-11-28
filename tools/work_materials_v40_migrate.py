"""Operator-only additive V4 cutover after verified independent restore."""
import argparse
import hashlib
import json
from pathlib import Path
import socket
import sqlite3
import tempfile
import work_backup
import work_hub_store as store
import work_materials_v40 as v
ROOT=Path(__file__).resolve().parents[1]
WORK='content/work-hub/work.sqlite3'
HUB='content/file-hub/catalog.sqlite3'

def db_snapshot(p):
    with sqlite3.connect(p.as_uri()+'?mode=ro',uri=True) as con:
        if con.execute('PRAGMA integrity_check').fetchone()[0]!='ok' or con.execute('PRAGMA foreign_key_check').fetchone():
            raise RuntimeError('SQLite integrity check failed')
        return v.source_snapshot(con)

def library_snapshot(root):
    data={}
    for p in (root/'library').rglob('*'):
        if p.is_symlink():raise RuntimeError('Unexpected symlink in library')
        if p.is_file():
            h=hashlib.sha256()
            with p.open('rb') as stream:
                for block in iter(lambda:stream.read(1024*1024),b''):h.update(block)
            data[p.relative_to(root).as_posix()]=h.hexdigest()
    return data

def ensure_same(before,after):
    if any(after.get(k)!=x for k,x in before.items()):raise RuntimeError('Original table rows changed')

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true')
    parser.add_argument('--port',type=int,default=8001)
    args=parser.parse_args()
    if (ROOT/'WORKSPACE_KIND').read_text().strip()!='KB_WORK_STANDALONE_V1' or Path(store.DB_PATH).resolve()!=(ROOT/WORK).resolve():
        raise RuntimeError('Only standalone Work source-root cutover supported')
    if args.apply:
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1',args.port))==0:raise RuntimeError('Stop local Work service before migration')
    backup=work_backup.create()
    print(json.dumps({'backup':backup['backup'],'files':backup['files'],'verified':backup['verified']}),flush=True)
    with tempfile.TemporaryDirectory(prefix='kbw-v40-verified-') as tmp:
        restored=Path(tmp)/'restored'
        work_backup.restore(Path(backup['backup']),restored)
        before=db_snapshot(restored/WORK);catalog=db_snapshot(restored/HUB);library=library_snapshot(restored)
        assert before==db_snapshot(ROOT/WORK),'Work database changed since backup'
        assert catalog==db_snapshot(ROOT/HUB),'File Hub changed since backup'
        assert library==library_snapshot(ROOT),'Library bytes changed since backup'
        result=v.migrate(restored/WORK,expected_source=before)
        dry=db_snapshot(restored/WORK);ensure_same(before,dry)
        assert v.migrate(restored/WORK,expected_source=dry)==result
        assert db_snapshot(restored/WORK)==dry
        print(json.dumps({'dryRun':result,'workRowsPreserved':sum(x[0] for x in before.values()),'fileHubRowsPreserved':sum(x[0] for x in catalog.values()),'libraryFilesVerified':len(library),'idempotent':True}),flush=True)
        if not args.apply:return
        assert catalog==db_snapshot(ROOT/HUB) and library==library_snapshot(ROOT),'File Hub changed during dry run'
        v.migrate(ROOT/WORK,expected_source=before)
        assert db_snapshot(ROOT/WORK)==dry
        assert catalog==db_snapshot(ROOT/HUB)
        assert library==library_snapshot(ROOT)
        print(json.dumps({'applied':True,'workIntegrity':'ok','fileHubIntegrity':'ok','existingWorkRowsPreserved':sum(x[0] for x in before.values()),'existingFileHubRowsPreserved':sum(x[0] for x in catalog.values()),'libraryFilesUnchanged':len(library),'registryReady':v.status(ROOT/WORK)['ready']}),flush=True)
if __name__=='__main__':main()
