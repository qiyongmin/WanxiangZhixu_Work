#!/usr/bin/env python3
"""Operator-only standalone Notes V3.6 cutover; no remote access.
Stop local Work service first. Creates a fresh verified backup, performs
dry run on restored data, checks exact original row digests inside the
production transaction, then verifies both databases. No backup overwrite.
"""
import argparse
import json
from pathlib import Path
import socket
import sqlite3
import tempfile
import work_backup
import work_notebook_v36 as v36
import work_hub_nodes as nodes
import work_hub_store as store

ROOT=Path(__file__).resolve().parents[1]

def verify_db(path):
    with sqlite3.connect(path.as_uri()+'?mode=ro',uri=True) as con:
        assert con.execute('PRAGMA integrity_check').fetchone()[0]=='ok', 'SQLite integrity check failed'
        assert not con.execute('PRAGMA foreign_key_check').fetchall(), 'Broken SQLite references'
    return 'ok'

def snapshot(path):
    with nodes._reader(path) as con:return v36._source_snapshot(con)

def report(db):
    with sqlite3.connect(db.as_uri()+'?mode=ro',uri=True) as con:
        events=con.execute('SELECT count(*) FROM work_note_events').fetchone()[0]
        docs=con.execute('SELECT count(*) FROM work_note_v36_event_documents').fetchone()[0]
        missing=con.execute("SELECT count(*) FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id WHERE s.role='journal' AND NOT EXISTS(SELECT 1 FROM work_note_v36_event_documents d WHERE d.page_id=p.id) AND NOT EXISTS(SELECT 1 FROM work_note_v36_drafts d WHERE d.page_id=p.id)").fetchone()[0]
        assert docs==events and missing==0,'Incomplete Event document mapping'
        return {'events':events,'ownedDocuments':docs,'unmappedJournalPages':missing}

def main():
    parser=argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply',action='store_true',help='Apply after verified backup and dry run')
    parser.add_argument('--port',type=int,default=8001)
    args=parser.parse_args()
    if (ROOT/'WORKSPACE_KIND').read_text().strip()!='KB_WORK_STANDALONE_V1':
        raise RuntimeError('Not standalone Work')
    live=(ROOT/'content/work-hub/work.sqlite3').resolve()
    hub=(ROOT/'content/file-hub/catalog.sqlite3').resolve()
    if Path(store.DB_PATH).resolve()!=live:
        raise RuntimeError('This command is limited to the standalone source-root data layout')
    if args.apply:
        with socket.socket() as s:
            if s.connect_ex(('127.0.0.1',args.port))==0:
                raise RuntimeError('Stop the Work service before migration')
    verify_db(live);verify_db(hub)
    backup=work_backup.create()
    archive=Path(backup['backup'])
    print(json.dumps({'backup':str(archive),'files':backup['files'],'verified':backup['verified']}),flush=True)
    with tempfile.TemporaryDirectory(prefix='kbw-v36-verified-') as temp:
        restore=Path(temp)/'restored'
        work_backup.restore(archive,restore)
        copy=restore/'content/work-hub/work.sqlite3'
        filecopy=restore/'content/file-hub/catalog.sqlite3'
        verify_db(copy);verify_db(filecopy)
        before=snapshot(copy)
        result=v36.migrate(copy,expected_source=before)
        assert all(not rows-snapshot(copy)[t] for t,rows in before.items())
        dry=report(copy);verify_db(copy)
        repeat=v36.migrate(copy)
        assert not any(repeat[k] for k in ('reused','newBodies','newEvents'))
        print(json.dumps({'dryRun':result,'verification':dry,'repeatedMigration':repeat,'originalRowsPreserved':sum(sum(x.values()) for x in before.values()),'restoredWorkIntegrity':'ok','restoredFileHubIntegrity':'ok'}),flush=True)
        if not args.apply:return
        applied=v36.migrate(live,expected_source=before)
        actual=report(live)
        assert applied==result and actual==dry, 'Cutover counts differ from verified dry run'
        verify_db(live);verify_db(hub)
        after=snapshot(live)
        assert all(not rows-after[t] for t,rows in before.items()),'Post-migration source verification failed'
        print(json.dumps({'applied':applied,'verification':actual,'workIntegrity':'ok','fileHubIntegrity':'ok','originalRowsPreserved':sum(sum(x.values()) for x in before.values())}),flush=True)

if __name__=='__main__':main()
