"""Unified Journal: explicit ownership, additive migration, shared document CAS."""
from __future__ import annotations
from collections import Counter
import contextlib
import hashlib
import html
import datetime as dt
import json
import sqlite3
import uuid
import work_notebook as nb
import work_notebook_v34 as v34
import work_notebook_v35 as v35
import work_hub_nodes as nodes

TABLE = 'work_note_v36_event_documents'
DRAFT = 'work_note_v36_drafts'
# Only source-of-truth tables; derived FTS/index outboxes may be refreshed.
PRESERVED = ('records','revisions','links','work_agent_writes','work_note_sections',
    'work_note_pages','work_note_events','work_note_page_revisions','work_note_event_revisions',
    'work_note_page_links','work_note_event_pages','work_note_event_tasks','work_note_legacy_map',
    'work_note_page_timeline','work_note_page_timeline_revisions','work_note_v35_docs',
    'work_note_v35_history','work_note_v35_refs','work_note_v35_staging','work_note_v35_file_outbox')

def _source_snapshot(con):
    return {t:Counter(hashlib.sha256(repr(tuple(r)).encode('utf-8')).hexdigest()
                      for r in con.execute('SELECT * FROM '+t)) for t in PRESERVED
            if con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(t,)).fetchone()}

def ready(con):
    return con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", (TABLE,)).fetchone() is not None

def status(path=None):
    with nodes._reader(path) as con:
        return {'ready': ready(con), 'version': 36}

def guard_body(con, pid):
    if ready(con) and (con.execute(f'SELECT 1 FROM {TABLE} WHERE page_id=?',(pid,)).fetchone()
                       or con.execute(f'SELECT 1 FROM {DRAFT} WHERE page_id=?',(pid,)).fetchone()):
        nb._err('Use the unified Event editor for this document','notebook_v36_owned_body',409)

def _event_any(con, eid):
    row=con.execute('SELECT * FROM work_note_events WHERE id=?',(eid,)).fetchone()
    if not row: nb._err('Event not found','notebook_event_not_found',404)
    return row

def _doc(con,eid):
    row=con.execute(f'SELECT * FROM {TABLE} WHERE event_id=?',(eid,)).fetchone()
    if not row: nb._err('Event document not found; run migration','notebook_v36_migration_required',409)
    return row

def _require(con):
    if not ready(con): nb._err('Notes V3.6 migration required','notebook_v36_migration_required',409)

def _details(con,e):
    d=_doc(con,e['id'])
    p=nb._page(con,d['page_id'],active=False)
    data=nb._event_detail(con,e)
    data['body']=nb._page_detail(con,p)
    data['pageIds']=[x for x in data['pageIds'] if x!=p['id']]
    data['linkedPages']=[dict(r) for r in con.execute('SELECT p.id,p.title,p.owner_id,p.section_id,p.revision,coalesce(p.archived_at,s.archived_at) AS archivedAt FROM work_note_event_pages l JOIN work_note_pages p ON p.id=l.page_id JOIN work_note_sections s ON s.id=p.section_id WHERE l.event_id=? AND p.id!=?',(e['id'],p['id']))]
    data['archivedAt']=e['archived_at']
    data['legacySummary']=d['legacy_summary']
    status_change=_status_metadata(con,e['id'])
    if status_change:
        data['tags']=['tasks'];data['statusChange']=status_change
    return data

def _snapshot(con,eid):
    e=_event_any(con,eid); d=_doc(con,eid)
    p=nb._page(con,d['page_id'],active=False)
    con.execute('INSERT OR IGNORE INTO work_note_v36_event_revisions VALUES(?,?,?,?)',
                (eid,e['revision'],p['revision'],json.dumps(_details(con,e),ensure_ascii=False)))

def _new_event(con,owner,title,day,kind='journal',time=None,tz=None,archived=None):
    if kind not in nb.TYPES: nb._err('Unknown Event type')
    day,time,tz,instant=nb._event_stamp(day,time,tz)
    eid=nb._uid('ne_'); now=nb._stamp()
    con.execute('INSERT INTO work_note_events(id,owner_id,kind,title,event_date,event_time,timezone,instant_utc,created_at,updated_at,archived_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
                (eid,owner,kind,nb._validate_title(title),day,time,tz,instant,now,now,archived))
    return eid

def _body(con,eid,pid,summary=''):
    con.execute(f'INSERT INTO {TABLE} VALUES(?,?,?)',(eid,pid,summary))
    _snapshot(con,eid)
    p=nb._page(con,pid,active=False)
    _queue_index(con,p)

def _queue_index(con,p):
    con.execute('INSERT INTO work_note_v35_index_outbox VALUES(?,?,?,?) ON CONFLICT(page_id) DO UPDATE SET revision=excluded.revision,status=excluded.status,updated_at=excluded.updated_at',(p['id'],p['revision'],'pending',nb._stamp()))

def ensure_general(con,owner):
    """Default ordinary Section; preserve customized names and archived choices."""
    import work_notebook_v37 as v37
    if v37.ready(con):
        # Project Notebook: only the L1 root owns ordinary Sections.
        return v37.general_section(con,nb._node(con,owner)[1])['id']
    existing=con.execute("SELECT id FROM work_note_sections WHERE owner_id=? AND (role='general' OR lower(trim(title))='general') ORDER BY CASE WHEN role='general' THEN 0 ELSE 1 END, position,id LIMIT 1",(owner,)).fetchone()
    if existing:return existing['id']
    return nb._section_create(con,owner,'General','general',migrating=True)['id']

def _backfill_general(con):
    owners=con.execute("SELECT s.owner_id FROM work_note_sections s JOIN records r ON r.id=s.owner_id WHERE s.role='journal' AND s.archived_at IS NULL AND r.archived_at IS NULL AND r.deleted_at IS NULL").fetchall()
    for row in owners:
        try:nb._node(con,row['owner_id'])
        except nodes.NodeError:continue
        ensure_general(con,row['owner_id'])

def migrate(path=None, *, expected_source=None):
    """Never rewrite original content, links or historical revisions."""
    with nodes._writer(path) as con:
        if not v34.ready(con) or not v35.ready(con): nb._err('V3.4 and V3.5 required')
        before=_source_snapshot(con)
        if expected_source is not None and before!=expected_source:
            nb._err('Work data changed since verified backup; stop writers and repeat backup','notebook_v36_backup_stale',409)
        con.execute(f'CREATE TABLE IF NOT EXISTS {TABLE}(event_id TEXT PRIMARY KEY REFERENCES work_note_events(id), page_id TEXT NOT NULL UNIQUE REFERENCES work_note_pages(id), legacy_summary TEXT NOT NULL DEFAULT \'\')')
        con.execute(f'CREATE TABLE IF NOT EXISTS {DRAFT}(page_id TEXT PRIMARY KEY REFERENCES work_note_pages(id), owner_id TEXT NOT NULL, discarded INTEGER NOT NULL DEFAULT 0)')
        con.execute('CREATE TABLE IF NOT EXISTS work_note_v36_event_revisions(event_id TEXT NOT NULL, event_revision INTEGER NOT NULL, body_revision INTEGER NOT NULL, snapshot_json TEXT NOT NULL, PRIMARY KEY(event_id,event_revision,body_revision))')
        events=con.execute('SELECT * FROM work_note_events ORDER BY id').fetchall()
        reused=created=0
        for e in events:
            if con.execute(f'SELECT 1 FROM {TABLE} WHERE event_id=?',(e['id'],)).fetchone(): continue
            links=con.execute('SELECT p.*,s.role FROM work_note_pages p JOIN work_note_event_pages l ON l.page_id=p.id JOIN work_note_sections s ON s.id=p.section_id WHERE l.event_id=?',(e['id'],)).fetchall()
            p=links[0] if len(links)==1 else None
            if p is not None and (p['role']!='journal' or p['owner_id']!=e['owner_id'] or bool(p['archived_at'])!=bool(e['archived_at']) or con.execute('SELECT count(*) FROM work_note_event_pages WHERE page_id=?',(p['id'],)).fetchone()[0]!=1 or con.execute(f'SELECT 1 FROM {TABLE} WHERE page_id=?',(p['id'],)).fetchone()): p=None
            if p is not None:
                _body(con,e['id'],p['id'],e['summary_html'] if e['summary_html']!=p['html'] else '')
                reused+=1
            else:
                sec=nb._find_or_create(con,e['owner_id'],'journal','Journal')
                p=nb._make_page(con,e['owner_id'],sec['id'],e['title'],e['summary_html'])
                if e['archived_at']: con.execute('UPDATE work_note_pages SET archived_at=? WHERE id=?',(e['archived_at'],p['id']))
                _body(con,e['id'],p['id'],e['summary_html'] if e['summary_html']!=p['html'] else '')
                created+=1
        pages=con.execute(f"SELECT p.* FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id WHERE s.role='journal' AND NOT EXISTS(SELECT 1 FROM {TABLE} d WHERE d.page_id=p.id) AND NOT EXISTS(SELECT 1 FROM {DRAFT} d WHERE d.page_id=p.id)").fetchall()
        for p in pages:
            day=v34._date_get(con,p['id']) or p['created_at'][:10]
            eid=_new_event(con,p['owner_id'],p['title'],day,archived=p['archived_at'])
            nb._event_revision(con,_event_any(con,eid))
            _body(con,eid,p['id'])
        _backfill_general(con)
        after=_source_snapshot(con)
        if any(rows-after[t] for t,rows in before.items()):
            nb._err('Original source rows changed during migration; rolled back','notebook_v36_migration_loss',409)
        if con.execute('PRAGMA foreign_key_check').fetchone() or con.execute('PRAGMA integrity_check').fetchone()[0]!='ok':
            nb._err('Migration integrity failed')
        con.execute('CREATE TABLE IF NOT EXISTS work_note_v36_migration_runs(run_id TEXT PRIMARY KEY, occurred_at TEXT NOT NULL, source_counts_json TEXT NOT NULL, source_digest TEXT NOT NULL, new_events INTEGER NOT NULL, new_bodies INTEGER NOT NULL, reused INTEGER NOT NULL)')
        if reused or created or pages or not con.execute('SELECT 1 FROM work_note_v36_migration_runs').fetchone():
            digest=hashlib.sha256(json.dumps({t:sorted(rows.items()) for t,rows in before.items()},sort_keys=True).encode()).hexdigest()
            con.execute('INSERT INTO work_note_v36_migration_runs VALUES(?,?,?,?,?,?,?)',(uuid.uuid4().hex,nb._stamp(),json.dumps({t:sum(rows.values()) for t,rows in before.items()}),digest,len(pages),created,reused))
        return {'ready':True,'reused':reused,'newBodies':created,'newEvents':len(pages)}

def event_view(params,path=None):
    with nodes._reader(path) as con:
        _require(con)
        owner=params.get('id'); nb._node(con,owner)
        eid=params.get('event')
        if not eid:
            pid=params.get('page')
            if not pid and params.get('note'):
                r=con.execute('SELECT page_id FROM work_note_legacy_map WHERE owner_id=? AND old_note_id=?',(owner,params['note'])).fetchone()
                pid=r[0] if r else None
            r=con.execute(f'SELECT event_id FROM {TABLE} WHERE page_id=?',(pid,)).fetchone()
            if not r: return {'eventId':None}
            eid=r[0]
        e=_event_any(con,eid);nb._same_root(con,owner,e['owner_id'])
        return _details(con,e)

def _status_metadata(con,eid):
    if not con.execute("SELECT 1 FROM sqlite_master WHERE name='work_note_status_events'").fetchone():return None
    r=con.execute("SELECT node_id,node_revision,old_status,new_status,occurred_at FROM work_note_status_events WHERE event_id=?",(eid,)).fetchone()
    return dict(r) if r else None

def record_status_event(con,old,after,now,actor=None,source=None):
    """One real Journal Event per successful task/workstream Revision, in the same transaction."""
    if not ready(con) or old is None or old["status"]==after["status"] or after["kind"] not in ("task","action","workstream","campaign"):
        return
    owner=after["id"]
    try:nb._node(con,owner)
    except nodes.NodeError:return
    con.execute("""CREATE TABLE IF NOT EXISTS work_note_status_events(
        node_id TEXT NOT NULL,node_revision INTEGER NOT NULL,event_id TEXT NOT NULL UNIQUE,
        old_status TEXT NOT NULL,new_status TEXT NOT NULL,occurred_at TEXT NOT NULL,
        PRIMARY KEY(node_id,node_revision))""")
    if con.execute("SELECT 1 FROM work_note_status_events WHERE node_id=? AND node_revision=?",(owner,after["revision"])).fetchone():return
    stamp=dt.datetime.fromisoformat(now.replace("Z","+00:00")).astimezone(dt.timezone.utc)
    # Use the Work host's IANA zone for the calendar day, keep original UTC
    # seconds in status metadata. Fall back to UTC for ambiguous DST minutes.
    import os
    from pathlib import Path
    from zoneinfo import ZoneInfo
    zone=os.environ.get("TZ") or "UTC"
    if not os.environ.get("TZ"):
        try:zone=str(Path("/etc/localtime").resolve()).split("/zoneinfo/",1)[1]
        except (IndexError,OSError):pass
    try:
        local=stamp.astimezone(ZoneInfo(zone))
        nb._event_stamp(local.date().isoformat(),local.strftime("%H:%M"),zone)
    except (ValueError,KeyError,OSError):
        zone="UTC";local=stamp
    day=local.date().isoformat()
    suffix=" · "+old["status"]+" → "+after["status"]
    title="Status · "+after["title"][:200-len("Status · ")-len(suffix)]+suffix
    body="<p><strong>"+html.escape(after["title"])+"</strong></p><p>"+html.escape(old["status"])+" → <strong>"+html.escape(after["status"])+"</strong></p><p>Automatically recorded from Work item Revision "+str(after["revision"])+".</p><p><a href=\"/app/n/"+html.escape(owner,quote=True)+"/overview\">Open work item</a></p>"
    sec=nb._find_or_create(con,owner,"journal","Journal")
    page=nb._make_page(con,owner,sec["id"],title,body)
    eid=_new_event(con,owner,title,day,"journal",local.strftime("%H:%M"),zone)
    con.execute("INSERT INTO work_note_status_events VALUES(?,?,?,?,?,?)",(owner,after["revision"],eid,old["status"],after["status"],now))
    if after["kind"] in ("task","action"):
        con.execute("INSERT OR IGNORE INTO work_note_event_tasks VALUES(?,?)",(eid,owner))
    v34.ensure_page_date(con,page["id"],day)
    nb._event_revision(con,_event_any(con,eid))
    _body(con,eid,page["id"])

def timeline(params,path=None):
    with nodes._reader(path) as con:
        _require(con);owner=params.get('id');_,root=nb._node(con,owner)
        index=nodes._Index(con); entries=[]
        scope=params.get('scope') or 'legacy'
        depth=len(index.chain(owner))
        if scope not in ('legacy','current','workstreams','descendants') or (scope=='workstreams' and depth!=1) or (scope=='descendants' and depth>2):
            nb._err('Unsupported Timeline scope for this level','notebook_timeline_scope')
        # Unscoped legacy callers keep their historical whole-root behavior.
        # Explicit UI scopes are applied before counts, pagination and filters.
        archived=str(params.get('archived','')) in ('1','true')
        for e in con.execute(f'SELECT e.*,d.page_id FROM work_note_events e JOIN {TABLE} d ON d.event_id=e.id'):
            try: _,r=nb._node(con,e['owner_id'])
            except nodes.NodeError: continue
            if r!=root or bool(e['archived_at'])!=archived: continue
            event_owner=e['owner_id']; chain=index.chain(event_owner)
            if scope=='current' and event_owner!=owner: continue
            if scope=='workstreams' and not (event_owner==owner or (len(chain)==2 and chain[0]==owner and index.rows[event_owner]['kind'] in ('workstream','campaign'))): continue
            if scope=='descendants' and owner not in chain: continue
            if params.get('source') and params['source']!=e['owner_id']: continue
            # V3.8: an item and everything below it (e.g. an L2 and its L3s).
            if params.get('under') and params['under'] not in chain: continue
            if params.get('kind') and params['kind']!=e['kind']: continue
            if params.get('from') and e['event_date']<params['from']: continue
            if params.get('to') and e['event_date']>params['to']: continue
            status_change=_status_metadata(con,e['id'])
            if params.get('tag')=='tasks' and not status_change:continue
            if (params.get('q') or '').casefold() not in (e['title']+(' tasks' if status_change else '')).casefold(): continue
            detail=nb._event_detail(con,e)
            entries.append({'key':'event:'+e['id'],'type':'event','eventId':e['id'],'eventOwnerId':e['owner_id'],'eventRevision':e['revision'],'pageId':None,'pageOwnerId':None,'pageRevision':None,'date':e['event_date'],'eventTime':e['event_time'],'title':e['title'],'kind':e['kind'],'sourcePath':detail['sourcePath'],'linkedPageIds':[p for p in detail['pageIds'] if p!=e['page_id']],'linkedTaskIds':detail['taskIds']})
            if status_change:entries[-1].update(tags=['tasks'],statusChange=status_change,timezone=e['timezone'])
        entries.sort(key=lambda x:(x['date'],x['eventTime'] or '',x.get('statusChange',{}).get('occurred_at',''),x['key']),reverse=True)
        limit=nb._int(params.get('limit',40),40,100); offset=nb._int(params.get('offset',0),0,1000000)
        return {'items':entries[offset:offset+limit],'total':len(entries),'rootId':root,'limit':limit,'offset':offset}

def reference_tree(params,path=None):
    with nodes._reader(path) as con:
        _require(con);_,root=nb._node(con,params.get('id'))
        index=nodes._Index(con); result=[]
        for p in con.execute("SELECT p.id,p.owner_id,p.title,s.title AS section_title,s.id AS section_id FROM work_note_pages p JOIN work_note_sections s ON s.id=p.section_id WHERE p.archived_at IS NULL AND s.archived_at IS NULL AND (s.role IS NULL OR s.role!='journal') ORDER BY s.position,p.position,p.id"):
            try: _,r=nb._node(con,p['owner_id'])
            except nodes.NodeError: continue
            if r!=root:continue
            result.append(dict(p,sourcePath=[{'id':n,'title':index.rows[n]['title']} for n in index.chain(p['owner_id'])]))
        return {'rootId':root,'items':result}

def draft_create(body,path=None):
    with nodes._writer(path) as con:
        _require(con);owner=body.get('id');nb._node(con,owner)
        sec=nb._find_or_create(con,owner,'journal','Journal')
        pg=nb._make_page(con,owner,sec['id'],'Event draft')
        con.execute(f'INSERT INTO {DRAFT}(page_id,owner_id) VALUES(?,?)',(pg['id'],owner))
        return {'page':pg}

def draft_view(params,path=None):
    with nodes._reader(path) as con:
        _require(con);owner=params.get('id');nb._node(con,owner)
        r=con.execute(f'SELECT * FROM {DRAFT} WHERE page_id=? AND owner_id=? AND discarded=0',(params.get('page'),owner)).fetchone()
        if not r:nb._err('Draft not found','notebook_v36_draft_missing',404)
        return nb._page_detail(con,nb._page(con,r['page_id']))

def event_history(params,path=None):
    with nodes._reader(path) as con:
        _require(con);e=_event_any(con,params.get('event'));nb._same_root(con,params.get('id'),e['owner_id'])
        pid=_doc(con,e['id'])['page_id']
        return {'events':[dict(r) for r in con.execute('SELECT revision,snapshot_json,occurred_at FROM work_note_event_revisions WHERE event_id=? ORDER BY revision DESC',(e['id'],))],
                'pages':[dict(r) for r in con.execute('SELECT revision,title,html,occurred_at FROM work_note_page_revisions WHERE page_id=? ORDER BY revision DESC',(pid,))],
                'combined':[dict(r) for r in con.execute('SELECT event_revision,body_revision,snapshot_json FROM work_note_v36_event_revisions WHERE event_id=? ORDER BY event_revision DESC,body_revision DESC',(e['id'],))]}

def draft_discard(body,path=None):
    with nodes._writer(path) as con:
        _require(con);pid=body.get('pageId')
        row=con.execute(f'SELECT * FROM {DRAFT} WHERE page_id=?',(pid,)).fetchone()
        if not row:nb._err('Draft not found')
        nb._node(con,row['owner_id'])
        con.execute(f'UPDATE {DRAFT} SET discarded=1 WHERE page_id=?',(pid,))
        con.execute('UPDATE work_note_pages SET archived_at=? WHERE id=?',(nb._stamp(),pid))
        return {'discarded':True}

def _links(con,eid,owner,pid,body):
    for field,table,column in [('referencePageIds','work_note_event_pages','page_id'),('relatedTaskIds','work_note_event_tasks','task_id')]:
        if field not in body:continue
        ids=body[field]
        if not isinstance(ids,list) or any(not isinstance(x,str) for x in ids) or len(ids)!=len(set(ids)) or len(ids)>100:nb._err('Invalid references')
        previous={r[0] for r in con.execute(f'SELECT {column} FROM {table} WHERE event_id=?',(eid,))}
        for target in ids:
            if column=='page_id':
                if target==pid:nb._err('Cannot reference own body')
                if target not in previous:
                    p=nb._page(con,target);nb._same_root(con,owner,p['owner_id'])
                    sec=nb._section(con,p['owner_id'],p['section_id'])
                    if sec['role']=='journal':nb._err('Choose a regular Section Page')
            elif target not in previous:
                r,_=nb._node(con,target);nb._same_root(con,owner,target)
                if r['kind'] not in ('task','action'):nb._err('Related item is not a Task')
        # Preserve old pairing edge for historical compatibility, not as a reference.
        if column=='page_id' and pid in previous:ids=ids+[pid]
        con.execute(f'DELETE FROM {table} WHERE event_id=?',(eid,))
        con.executemany(f'INSERT INTO {table}(event_id,{column}) VALUES(?,?)',[(eid,x) for x in ids])

def event_save(body,path=None,*,connection=None,historical_restore=False):
    with (nodes._writer(path) if connection is None else contextlib.nullcontext(connection)) as con:
        _require(con);eid=body.get('eventId');new=not eid
        if new:
            pid=body.get('pageId')
            draft=con.execute(f'SELECT * FROM {DRAFT} WHERE page_id=? AND discarded=0',(pid,)).fetchone()
            if not draft:nb._err('Draft not found')
            owner=draft['owner_id'];nb._node(con,owner)
        else:
            e=_event_any(con,eid);owner=e['owner_id'];nb._node(con,owner)
            if e['archived_at'] or type(body.get('baseRevision')) is not int or e['revision']!=body['baseRevision']:nb._err('Event Revision conflict','revision_conflict',409)
            pid=_doc(con,eid)['page_id']
        p=nb._page(con,pid)
        if type(body.get('bodyBaseRevision')) is not int or p['revision']!=body['bodyBaseRevision']:nb._err('Body Revision conflict','revision_conflict',409)
        title=nb._validate_title(body.get('title'));kind=body.get('kind')
        if kind not in nb.TYPES:nb._err('Unknown Event type')
        day,time,tz,instant=nb._event_stamp(body.get('eventDate'),body.get('eventTime'),body.get('timezone'))
        if 'json' in body:
            v35.document_save({'pageId':pid,'baseRevision':p['revision'],'title':title,'json':body['json']},path,connection=con,historical_restore=historical_restore)
        else:
            html=nb._validate_html(body['html']) if 'html' in body else p['html']
            if historical_restore and connection is not None and v35._doc_row(con,pid):
                # Explicit restore of an authenticated old HTML snapshot. Keep
                # all JSON history, detach only the current derived references.
                for r in con.execute('SELECT DISTINCT file_id FROM work_note_v35_refs WHERE page_id=?',(pid,)):
                    con.execute("INSERT INTO work_note_v35_file_outbox(operation_id,page_id,file_id,operation,state,created_at) VALUES(?,?,?,'unlink','pending',?)",(uuid.uuid4().hex,pid,r['file_id'],nb._stamp()))
                con.execute('DELETE FROM work_note_v35_refs WHERE page_id=?',(pid,))
                con.execute('DELETE FROM work_note_v35_docs WHERE page_id=?',(pid,))
            elif html!=p['html']:v35.legacy_write_allowed(con,pid,html)
            # Metadata-only changes preserve the existing exact HTML and JSON.
            if p['title']!=title or html!=p['html'] or historical_restore:
                if v35._doc_row(con,pid):
                    v35.document_save({'pageId':pid,'baseRevision':p['revision'],'title':title,'json':json.loads(v35._doc_row(con,pid)['json_text'])},path,connection=con)
                else:
                    con.execute('UPDATE work_note_pages SET title=?,html=?,revision=revision+1,updated_at=? WHERE id=?',(title,html,nb._stamp(),pid))
                    con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',(pid,p['revision']+1,title,html,'user','notebook:v36-body',nb._stamp()))
        if new:
            eid=_new_event(con,owner,title,day,kind,time,tz)
            con.execute(f'INSERT INTO {TABLE} VALUES(?,?,?)',(eid,pid,''))
            con.execute(f'DELETE FROM {DRAFT} WHERE page_id=?',(pid,))
        else:
            con.execute('UPDATE work_note_events SET title=?,kind=?,event_date=?,event_time=?,timezone=?,instant_utc=?,revision=revision+1,updated_at=? WHERE id=?',(title,kind,day,time,tz,instant,nb._stamp(),eid))
        _links(con,eid,owner,pid,body)
        retag=body.get('ownerId')
        if retag and retag!=owner:
            # V3.8 level tag: the Event (and its body page) move to another level of the same L1.
            nb._same_root(con,owner,retag)
            journal=nb._find_or_create(con,retag,'journal','Journal')
            current=nb._page(con,pid);rev=current['revision']+1;stamp=nb._stamp()
            con.execute('UPDATE work_note_pages SET owner_id=?,section_id=?,revision=?,updated_at=? WHERE id=?',(retag,journal['id'],rev,stamp,pid))
            con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',(pid,rev,current['title'],current['html'],'user','notebook:v38-level-tag',stamp))
            doc=v35._doc_row(con,pid)
            if doc:
                con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?',(rev,pid))
                con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',(pid,rev,doc['json_text'],doc['markdown_text'],doc['html_text']))
            con.execute('UPDATE work_note_events SET owner_id=?,updated_at=? WHERE id=?',(retag,stamp,eid))
            owner=retag
        # Maintain the legacy date projection without overwriting old revisions.
        pg=nb._page(con,pid)
        if v34._date_get(con,pid)!=day:
            rev=pg['revision']+1;stamp=nb._stamp()
            con.execute('UPDATE work_note_pages SET revision=?,updated_at=? WHERE id=?',(rev,stamp,pid))
            con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',(pid,rev,pg['title'],pg['html'],'user','notebook:v36-date',stamp))
            doc=v35._doc_row(con,pid)
            if doc:
                con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?',(rev,pid))
                con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',(pid,rev,doc['json_text'],doc['markdown_text'],doc['html_text']))
            v34._date_put(con,pid,day,rev,'notebook:v36-date',stamp=stamp)
        _queue_index(con,nb._page(con,pid))
        e=_event_any(con,eid);nb._event_revision(con,e);_snapshot(con,eid)
        result={'event':_details(con,e)}
    if connection is None:
        try:v35.index_page(pid,path);v35.reconcile_file_links(path)
        except (ValueError,OSError,sqlite3.Error):pass
    return result

def restore_revision(body,path=None):
    """Restore a server-owned combined snapshot as a new joint Revision."""
    with nodes._writer(path) as con:
        _require(con);eid=body.get('eventId');e=_event_any(con,eid)
        nb._node(con,e['owner_id'])
        er,br=body.get('eventRevision'),body.get('bodyRevision')
        if type(er) is not int or type(br) is not int:nb._err('Invalid history Revision')
        row=con.execute('SELECT snapshot_json FROM work_note_v36_event_revisions WHERE event_id=? AND event_revision=? AND body_revision=?',(eid,er,br)).fetchone()
        if not row:nb._err('Combined Revision not found','notebook_revision_not_found',404)
        old=json.loads(row[0]);pg=old['body']
        if pg['id']!=_doc(con,eid)['page_id']:nb._err('Historical ownership mismatch',status=409)
        payload={'eventId':eid,'baseRevision':body.get('baseRevision'),'bodyBaseRevision':body.get('bodyBaseRevision'),
                 'title':old['title'],'kind':old['kind'],'eventDate':old['event_date'],'eventTime':old['event_time'],'timezone':old['timezone'],
                 'referencePageIds':old['pageIds'],'relatedTaskIds':old['taskIds']}
        if pg.get('documentJson') is not None:payload['json']=pg['documentJson']
        else:payload['html']=pg['html']
        result=event_save(payload,path,connection=con,historical_restore=True)
    try:v35.index_page(pg['id'],path);v35.reconcile_file_links(path)
    except (ValueError,OSError,sqlite3.Error):pass
    return result

def event_lifecycle(body,path=None):
    with nodes._writer(path) as con:
        _require(con);e=_event_any(con,body.get('eventId'));nb._node(con,e['owner_id'])
        pid=_doc(con,e['id'])['page_id'];p=nb._page(con,pid,active=False)
        if type(body.get('baseRevision')) is not int or e['revision']!=body['baseRevision'] or type(body.get('bodyBaseRevision')) is not int or p['revision']!=body['bodyBaseRevision']:nb._err('Revision conflict','revision_conflict',409)
        archive=body.get('action')=='notebook-v36-event-archive'
        if bool(e['archived_at'])==archive:nb._err('Invalid Event state')
        stamp=nb._stamp();value=stamp if archive else None
        con.execute('UPDATE work_note_events SET archived_at=?,revision=revision+1,updated_at=? WHERE id=?',(value,stamp,e['id']))
        con.execute('UPDATE work_note_pages SET archived_at=?,revision=revision+1,updated_at=? WHERE id=?',(value,stamp,pid))
        con.execute('INSERT INTO work_note_page_revisions VALUES(?,?,?,?,?,?,?)',(pid,p['revision']+1,p['title'],p['html'],'user','notebook:v36-lifecycle',stamp))
        doc=v35._doc_row(con,pid)
        if doc:
            con.execute('UPDATE work_note_v35_docs SET source_revision=? WHERE page_id=?',(p['revision']+1,pid))
            con.execute('INSERT INTO work_note_v35_history VALUES(?,?,?,?,?)',(pid,p['revision']+1,doc['json_text'],doc['markdown_text'],doc['html_text']))
        _queue_index(con,nb._page(con,pid,active=False))
        e=_event_any(con,e['id']);nb._event_revision(con,e);_snapshot(con,e['id'])
        result={'event':_details(con,e)}
    try:v35.index_page(pid,path)
    except (ValueError,OSError,sqlite3.Error):pass
    return result
