"""Local immutable multi-file resource releases.

The source files remain File Hub originals. Package publications are atomic
SQLite snapshots, NOT multi-file in-place writes. This is deliberate: external
editors can never see a partially updated release. Reimport explicitly captures
the current registered sources; editing package drafts changes releases only.
"""
from __future__ import annotations
import base64
import hashlib
import json
from pathlib import Path, PurePosixPath
import file_hub as hub
import work_materials_v40 as v
import work_hub_nodes as nodes
import work_notebook as nb

TEXT={'.html','.css','.js','.json','.md','.txt','.csv'}
ALLOWED=TEXT|{'.png','.jpg','.jpeg','.gif','.webp','.svg','.woff','.woff2'}
MAX_FILES=40
MAX_BYTES=2_000_000

def migrate(con):
    con.execute('CREATE TABLE IF NOT EXISTS work_material_package_clock(resource_id TEXT PRIMARY KEY,revision INTEGER NOT NULL)')
    con.execute("""CREATE TABLE IF NOT EXISTS work_material_package_versions(
        resource_id TEXT NOT NULL REFERENCES work_material_resources(id),
        revision INTEGER NOT NULL,manifest TEXT NOT NULL,sha TEXT NOT NULL,
        created_at TEXT NOT NULL,PRIMARY KEY(resource_id,revision))""")
    con.execute("""CREATE TABLE IF NOT EXISTS work_material_package_drafts(
        resource_id TEXT PRIMARY KEY REFERENCES work_material_resources(id),
        base_revision INTEGER NOT NULL,revision INTEGER NOT NULL,
        manifest TEXT NOT NULL,updated_at TEXT NOT NULL)""")

def _digest(manifest):
    return hashlib.sha256(json.dumps(manifest,sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()

def _row(con,rid,revision=None):
    if revision is None:
        return con.execute("SELECT * FROM work_material_package_versions WHERE resource_id=? ORDER BY revision DESC LIMIT 1",(rid,)).fetchone()
    return con.execute("SELECT * FROM work_material_package_versions WHERE resource_id=? AND revision=?",(rid,revision)).fetchone()

def _assets(owner,rid,path):
    r,assoc=v._access(owner,rid,path)
    entry=v._file(r['file_id'])
    base=PurePosixPath(entry['path']).parent
    visible=v._visible(owner,path)
    files=[]
    with hub._db() as con:
        for fid,scope in visible.items():
            if scope['inherited'] or scope['pinnedRevision'] is not None:continue
            row=hub._file(fid,con)
            p=PurePosixPath(row['path'])
            if row['deleted'] or not p.is_relative_to(base) or p.suffix.lower() not in ALLOWED:continue
            rel=p.relative_to(base).as_posix()
            if any(x in ('.','..') for x in PurePosixPath(rel).parts):continue
            files.append({'fileId':fid,'path':rel,'revision':row['revision'],'size':row['size'],'editable':p.suffix.lower() in TEXT})
    return r,assoc,entry,files

def view(params,path=None):
    owner=params.get('id');rid=params.get('resource')
    r,assoc,entry,files=_assets(owner,rid,path)
    revision=params.get('packageRevision')
    if revision is not None:
        try:revision=int(revision)
        except (ValueError,TypeError):nb._err('Invalid package revision')
        if revision<1:nb._err('Invalid package revision')
    with nodes._reader(path) as con:
        current=_row(con,rid)
        selected=_row(con,rid,revision)
        if revision is not None and not selected:nb._err('Package release not found','resource_missing',404)
        draft=con.execute("SELECT * FROM work_material_package_drafts WHERE resource_id=?",(rid,)).fetchone()
        history=[dict(x) for x in con.execute("SELECT revision,sha,created_at FROM work_material_package_versions WHERE resource_id=? ORDER BY revision DESC",(rid,))]
    if assoc['pinnedRevision'] is not None:
        nb._err('Pinned single-file evidence cannot open a different package','resource_read_only',403)
    editable=not r['archived'] and not assoc['inherited'] and revision is None
    return {'latestRevision':current['revision'] if current else 0,'revision':selected['revision'] if selected else 0,
        'manifest':json.loads(selected['manifest']) if selected else None,'history':history,'candidates':files if editable else [],
        'editable':editable,'entryFileId':entry['id'],'draft':({'baseRevision':draft['base_revision'],'revision':draft['revision'],'manifest':json.loads(draft['manifest'])} if draft and editable else None)}

def capture(body,path=None):
    """Explicit selection only. Never traverse a caller-controlled directory."""
    owner=body.get('id');rid=body.get('resource')
    with v.LOCK:
        r,_=v._access(owner,rid,path,True)
        _,_,entry,files=_assets(owner,rid,path)
        ids=body.get('fileIds')
        if not isinstance(ids,list) or not 1<=len(ids)<=MAX_FILES or any(not isinstance(x,str) for x in ids) or len(set(ids))!=len(ids) or entry['id'] not in ids:
            nb._err('Select entry HTML and 0–39 linked assets')
        candidates={f['fileId']:f for f in files}
        if not set(ids)<=set(candidates):nb._err('Package member is not a permitted linked file','resource_scope',403)
        if sum(candidates[f]['size'] for f in ids)>MAX_BYTES:nb._err('Package source limit is 2 MB')
        with hub._lock:
            members=[];total=0
            for fid in ids:
                meta=candidates[fid]
                with hub._db() as con:row=dict(hub._file(fid,con))
                if row['deleted'] or row['revision']!=meta['revision']:nb._err('Package source changed; reload','revision_conflict',409)
                src=hub._path(row['path'])
                if src.stat().st_size>MAX_BYTES-total:nb._err('Package source limit is 2 MB')
                raw=src.read_bytes();total+=len(raw);sha=hashlib.sha256(raw).hexdigest()
                if sha!=row['sha'] or total>MAX_BYTES:nb._err('Package source changed; synchronize File Hub','revision_conflict',409)
                if meta['editable']:
                    try:content=raw.decode('utf-8')
                    except UnicodeError:nb._err('Package text must be UTF-8')
                    encoding='utf8'
                else:content=base64.b64encode(raw).decode();encoding='base64'
                members.append({'fileId':fid,'path':meta['path'],'sourceRevision':row['revision'],'sourceSha':sha,'encoding':encoding,'content':content})
            # Recheck originals after capture, before recording a consistent release.
            for member in members:
                with hub._db() as con:row=hub._file(member['fileId'],con)
                if row['revision']!=member['sourceRevision'] or hub._sha(hub._path(row['path']))!=member['sourceSha']:
                    nb._err('Package source changed during capture','revision_conflict',409)
        manifest={'format':1,'entry':candidates[entry['id']]['path'],'files':sorted(members,key=lambda m:m['path'])}
        return _publish_capture(rid,manifest,body.get('baseRevision'),path)

def _publish_capture(rid,manifest,base,path):
    with nodes._writer(path) as con:
        current=_row(con,rid);actual=current['revision'] if current else 0
        if type(base) is not int or base!=actual:nb._err('Package release changed','revision_conflict',409)
        if con.execute('SELECT 1 FROM work_material_package_drafts WHERE resource_id=?',(rid,)).fetchone():nb._err('Publish or discard existing package draft before reimport','revision_conflict',409)
        rev=actual+1
        con.execute('INSERT INTO work_material_package_versions VALUES(?,?,?,?,?)',(rid,rev,json.dumps(manifest,ensure_ascii=False),_digest(manifest),nb._stamp()))
    return {'packageRevision':rev}

def save(body,path=None):
    rid=body.get('resource')
    with v.LOCK:
        v._access(body.get('id'),rid,path,True)
        edits=body.get('edits')
        if not isinstance(edits,dict) or len(edits)>MAX_FILES:nb._err('Invalid package draft')
        with nodes._writer(path) as con:
            current=_row(con,rid)
            if not current or body.get('baseRevision')!=current['revision']:nb._err('Package release changed','revision_conflict',409)
            old=con.execute('SELECT * FROM work_material_package_drafts WHERE resource_id=?',(rid,)).fetchone()
            expected=old['revision'] if old else 0
            if type(body.get('draftRevision')) is not int or body['draftRevision']!=expected:nb._err('Package draft changed','revision_conflict',409)
            manifest=json.loads(current['manifest'])
            editable={m['path'] for m in manifest['files'] if m['encoding']=='utf8'}
            if not set(edits)<=editable or any(not isinstance(x,str) for x in edits.values()):nb._err('Only existing package text files are editable')
            total=0
            for member in manifest['files']:
                if member['path'] in edits:member['content']=edits[member['path']]
                total+=len(member['content'].encode()) if member['encoding']=='utf8' else len(base64.b64decode(member['content'],validate=True))
            if total>MAX_BYTES:nb._err('Package source limit is 2 MB')
            # Revision numbers never reset, including after publishing/discarding.
            clock=con.execute('SELECT revision FROM work_material_package_clock WHERE resource_id=?',(rid,)).fetchone()
            rev=max(expected+1,current['revision']*1000000+1,(clock['revision']+1) if clock else 1)
            con.execute('INSERT OR REPLACE INTO work_material_package_clock VALUES(?,?)',(rid,rev))
            con.execute('INSERT OR REPLACE INTO work_material_package_drafts VALUES(?,?,?,?,?)',(rid,current['revision'],rev,json.dumps(manifest,ensure_ascii=False),nb._stamp()))
        return {'draftRevision':rev}

def publish(body,path=None):
    rid=body.get('resource')
    with v.LOCK:
        v._access(body.get('id'),rid,path,True)
        with nodes._writer(path) as con:
            current=_row(con,rid)
            draft=con.execute('SELECT * FROM work_material_package_drafts WHERE resource_id=?',(rid,)).fetchone()
            if not draft or not current or draft['base_revision']!=current['revision'] or body.get('draftRevision')!=draft['revision']:
                nb._err('Package draft/release changed','revision_conflict',409)
            rev=current['revision']+1
            con.execute('INSERT INTO work_material_package_versions VALUES(?,?,?,?,?)',(rid,rev,draft['manifest'],_digest(json.loads(draft['manifest'])),nb._stamp()))
            con.execute('DELETE FROM work_material_package_drafts WHERE resource_id=?',(rid,))
        return {'packageRevision':rev}

def discard(body,path=None):
    rid=body.get('resource')
    with v.LOCK:
        v._access(body.get('id'),rid,path,True)
        with nodes._writer(path) as con:
            cur=con.execute('DELETE FROM work_material_package_drafts WHERE resource_id=? AND revision=?',(rid,body.get('draftRevision')))
            if not cur.rowcount:nb._err('Package draft changed','revision_conflict',409)
    return {'discarded':True}
