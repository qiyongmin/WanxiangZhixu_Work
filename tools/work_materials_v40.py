"""Additive local Living Resources registry and single HTML Source Studio.
The existing File Hub remains the authority for original bytes and revisions.
"""
from __future__ import annotations
import hashlib
from html.parser import HTMLParser
from pathlib import Path
import threading
import file_hub as hub
import work_hub_nodes as nodes
import work_notebook as nb

TABLE='work_material_resources'
LOCK=threading.RLock()
LIMIT=1_000_000

def ready(con):
    return bool(con.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",(TABLE,)).fetchone())

def source_snapshot(con):
    result={}
    for table, in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name"):
        escaped=table.replace('"','""')
        hashes=sorted(hashlib.sha256(repr(tuple(r)).encode()).hexdigest() for r in con.execute('SELECT * FROM "'+escaped+'"'))
        result[table]=(len(hashes),hashlib.sha256(''.join(hashes).encode()).hexdigest())
    return result

def migrate(path=None,*,expected_source=None):
    with nodes._writer(path) as con:
        before=source_snapshot(con)
        if expected_source is not None and before!=expected_source:nb._err('Work database changed since verified backup','migration_backup_stale',409)
        con.execute(f"""CREATE TABLE IF NOT EXISTS {TABLE}(
          id TEXT PRIMARY KEY,file_id TEXT NOT NULL UNIQUE,title TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',created_at TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1,archived INTEGER NOT NULL DEFAULT 0)""")
        con.execute("""CREATE TABLE IF NOT EXISTS work_material_resource_drafts(
          resource_id TEXT PRIMARY KEY REFERENCES work_material_resources(id),
          base_revision INTEGER NOT NULL,base_sha TEXT NOT NULL,
          source TEXT NOT NULL,revision INTEGER NOT NULL,updated_at TEXT NOT NULL)""")
        con.execute("""CREATE TABLE IF NOT EXISTS work_material_resource_publications(
          resource_id TEXT NOT NULL,draft_revision INTEGER NOT NULL,
          base_revision INTEGER NOT NULL,sha TEXT NOT NULL,state TEXT NOT NULL,
          published_revision INTEGER,created_at TEXT NOT NULL,
          PRIMARY KEY(resource_id,draft_revision))""")
        con.execute("""CREATE TABLE IF NOT EXISTS work_material_resource_index(
          resource_id TEXT NOT NULL,revision INTEGER NOT NULL,sha TEXT NOT NULL,
          text TEXT NOT NULL,status TEXT NOT NULL,indexed_at TEXT NOT NULL,
          PRIMARY KEY(resource_id,revision,sha))""")
        import work_resource_packages
        work_resource_packages.migrate(con)
        after=source_snapshot(con)
        if any(after.get(t)!=value for t,value in before.items()):nb._err('Migration would change original rows','migration_data_loss',409)
        if con.execute('PRAGMA foreign_key_check').fetchone():nb._err('Migration foreign key check failed')
    return {'ready':True,'version':40}

def status(path=None):
    with nodes._reader(path) as con:return {'ready':ready(con),'version':40}

def _require(con):
    if not ready(con):nb._err('Materials V4 migration required','materials_v40_migration_required',409)

def _visible(owner,path):
    with nodes._reader(path) as con:nb._node(con,owner)
    view=nodes.materials_view(owner,path=path,max_results=None)
    result={}
    for bucket in ('items','fileHubRefs','inherited','inheritedFileHubRefs'):
        for item in view.get(bucket,[]):
            fid=item.get('fileId')
            if fid and fid not in result and not item.get('missing'):
                result[fid]={'fileId':fid,'sourceNodeId':item.get('sourceNodeId') or owner,
                    'sourceTitle':item.get('sourceTitle') or '', 'inherited':bucket.startswith('inherited'),
                    'pinnedRevision':item.get('pinnedRevision')}
    return result

def _file(fid):
    try:
        with hub._db() as con:r=dict(hub._file(fid,con))
    except hub.Missing:nb._err('File unavailable','resource_file_missing',404)
    if r['deleted'] or Path(r['path']).suffix.lower()!='.html':nb._err('Only active HTML files are supported','resource_file_type')
    return r

def _inspect(fid,revision=None):
    row=_file(fid)
    try:src,name=hub.content(fid,revision)
    except hub.Missing:nb._err('File revision unavailable','resource_file_missing',404)
    if revision is None or revision==row['revision']:
        expected=row['sha']
    else:
        with hub._db() as con:
            record=con.execute('SELECT sha FROM versions WHERE file_id=? AND revision=?',(fid,revision)).fetchone()
        expected=record['sha'] if record else None
    digest=hub._sha(src)
    if digest!=expected:nb._err('File bytes changed or historical snapshot unavailable','revision_conflict',409)
    return row,src,digest

def _read(fid,revision=None):
    row,src,digest=_inspect(fid,revision)
    if src.stat().st_size>LIMIT:nb._err('Source editor limit is 1 MB','resource_source_limit')
    raw=src.read_bytes()
    if hashlib.sha256(raw).hexdigest()!=digest:nb._err('File bytes changed','revision_conflict',409)
    try:source=raw.decode('utf-8')
    except UnicodeError:nb._err('Non-UTF-8 source: use external editor','resource_encoding')
    return row,source,digest

def _resource(con,rid):
    _require(con)
    r=con.execute(f'SELECT * FROM {TABLE} WHERE id=?',(rid,)).fetchone()
    if not r:nb._err('Resource not found','resource_missing',404)
    return dict(r)

def _access(owner,rid,path,write=False):
    visible=_visible(owner,path)
    with nodes._reader(path) as con:r=_resource(con,rid)
    assoc=visible.get(r['file_id'])
    if not assoc:nb._err('Resource is not linked to this project','resource_scope',403)
    if write and (r['archived'] or assoc['inherited'] or assoc['pinnedRevision'] is not None):
        nb._err('Open the owning Material to edit; inherited or pinned evidence is read only','resource_read_only',403)
    return r,assoc

def listing(params,path=None):
    owner=params.get('id'); visible=_visible(owner,path)
    with nodes._reader(path) as con:
        _require(con)
        registry={r['file_id']:dict(r) for r in con.execute(f'SELECT * FROM {TABLE}')}
    items=[]
    for fid,assoc in visible.items():
        try:r=_file(fid)
        except nodes.NodeError:continue
        resource=registry.get(fid)
        items.append({**assoc,'id':resource['id'] if resource else None,'registered':bool(resource),
            'title':resource['title'] if resource else Path(r['path']).stem,
            'description':resource['description'] if resource else '', 'archived':bool(resource and resource['archived']),
            'registryRevision':resource['revision'] if resource else None,'name':Path(r['path']).name,
            'fileRevision':r['revision'],'size':r['size']})
    q=(params.get('q') or '').casefold()
    return {'items':sorted([r for r in items if q in (r['title']+' '+r['name']+' '+r['description']).casefold()],key=lambda r:(not r['registered'],r['title'].casefold()))}

def register(body,path=None):
    owner=body.get('id');fid=body.get('fileId')
    assoc=_visible(owner,path).get(fid)
    if not assoc:nb._err('File not linked to this project','resource_scope',403)
    if assoc['inherited'] or assoc['pinnedRevision'] is not None:nb._err('Register at the original owning Material','resource_read_only',403)
    r=_file(fid);rid='res_'+fid.removeprefix('file_')
    title=(body.get('title') or Path(r['path']).stem).strip()
    if not title or len(title)>200:nb._err('Invalid Resource title')
    with nodes._writer(path) as con:
        _require(con)
        con.execute(f'INSERT OR IGNORE INTO {TABLE}(id,file_id,title,created_at) VALUES(?,?,?,?)',(rid,fid,title,nb._stamp()))
    try:refresh_index({'id':owner,'resource':rid},path)
    except (nodes.NodeError,OSError):pass
    return {'id':rid}

class Knowledge(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True);self.hidden=0;self.parts=[]
    def handle_starttag(self,tag,attrs):
        if tag in ('script','style','template'):self.hidden+=1
        if not self.hidden and tag in ('p','h1','h2','h3','h4','h5','h6','tr','li','br','td','th'):self.parts.append('\n')
    def handle_endtag(self,tag):
        if tag in ('script','style','template'):self.hidden=max(0,self.hidden-1)
    def handle_data(self,data):
        if not self.hidden:self.parts.append(data)

def detail(params,path=None):
    r,assoc=_access(params.get('id'),params.get('resource'),path)
    row=_file(r['file_id'])
    with nodes._reader(path) as con:
        draft=con.execute('SELECT * FROM work_material_resource_drafts WHERE resource_id=?',(r['id'],)).fetchone()
    revision=params.get('revision')
    if revision is not None:
        try:revision=int(revision)
        except (ValueError,TypeError):nb._err('Invalid revision')
        if revision<1:nb._err('Invalid revision')
    if assoc['pinnedRevision'] is not None:
        if revision is not None and revision!=assoc['pinnedRevision']:nb._err('Material is pinned to different revision','resource_read_only',403)
        revision=assoc['pinnedRevision']
    _,source_path,sha=_inspect(r['file_id'],revision)
    size=source_path.stat().st_size
    source_status='available'
    with source_path.open('rb') as stream:raw=stream.read(LIMIT+1)
    if len(raw)>LIMIT:
        source_status='too_large'; source='';extract=raw[:LIMIT].decode('utf-8',errors='replace')
    else:
        if hashlib.sha256(raw).hexdigest()!=sha:nb._err('File changed during read','revision_conflict',409)
        try:source=raw.decode('utf-8');extract=source
        except UnicodeError:source_status='encoding';source='';extract=raw.decode('utf-8',errors='replace')
    with nodes._reader(path) as con:
        cached=con.execute('SELECT text,status FROM work_material_resource_index WHERE resource_id=? AND revision=? AND sha=?',(r['id'],revision or row['revision'],sha)).fetchone()
    if cached:knowledge={'text':cached['text'],'status':cached['status'],'sha':sha}
    else:
        parser=Knowledge();parser.feed(extract)
        knowledge={'text':''.join(parser.parts)[:100000],'status':'partial' if source_status!='available' else 'static','sha':sha}
    with hub._db() as con:
        history=[dict(v) for v in con.execute('SELECT revision,sha,size,source,at FROM versions WHERE file_id=? ORDER BY revision DESC',(r['file_id'],))]
    return {**r,'fileId':r['file_id'],'name':Path(row['path']).name,'fileRevision':row['revision'],
      'viewRevision':revision or row['revision'],'sha':sha,'source':source,'size':size,'sourceStatus':source_status,
      'pinned':revision is not None,
      'editable':not r['archived'] and not assoc['inherited'] and revision is None and source_status=='available',
      'draft':dict(draft) if draft and not assoc['inherited'] and revision is None and source_status=='available' else None,
      'history':history,'knowledge':knowledge}

def save_draft(body,path=None):
    rid=body.get('resource');owner=body.get('id')
    with LOCK:
        r,_=_access(owner,rid,path,True)
        source=body.get('source')
        if not isinstance(source,str) or len(source.encode('utf-8'))>LIMIT:nb._err('Source must be UTF-8, max 1 MB')
        base=body.get('baseRevision');sha=body.get('baseSha');expected=body.get('draftRevision')
        if type(base) is not int or type(expected) is not int:nb._err('Invalid revision')
        with nodes._writer(path) as con:
            old=con.execute('SELECT * FROM work_material_resource_drafts WHERE resource_id=?',(rid,)).fetchone()
            if old:
                if old['revision']!=expected or old['base_revision']!=base or old['base_sha']!=sha:nb._err('Draft changed; keep local edits and reload','revision_conflict',409)
            else:
                row,_,digest=_read(r['file_id'])
                if expected!=0 or base!=row['revision'] or digest!=sha:nb._err('Original changed; reload before creating draft','revision_conflict',409)
            rev=expected+1
            con.execute('INSERT OR REPLACE INTO work_material_resource_drafts VALUES(?,?,?,?,?,?)',(rid,base,sha,source,rev,nb._stamp()))
        return {'draftRevision':rev}

def publish(body,path=None):
    rid=body.get('resource');owner=body.get('id')
    with LOCK:
        r,_=_access(owner,rid,path,True)
        with nodes._writer(path) as con:
            d=con.execute('SELECT * FROM work_material_resource_drafts WHERE resource_id=?',(rid,)).fetchone()
            if not d or d['revision']!=body.get('draftRevision'):nb._err('Draft revision conflict','revision_conflict',409)
            d=dict(d);digest=hashlib.sha256(d['source'].encode()).hexdigest()
            con.execute('INSERT OR IGNORE INTO work_material_resource_publications VALUES(?,?,?,?,?,?,?)',
                        (rid,d['revision'],d['base_revision'],digest,'pending',None,nb._stamp()))
        row,_,sha=_read(r['file_id'])
        # Recovery after a successful File Hub write but before Work DB finalization.
        if not (sha==digest and row['revision'] in (d['base_revision'],d['base_revision']+1)):
            if row['revision']!=d['base_revision'] or sha!=d['base_sha']:nb._err('Original changed; draft retained. Compare and resolve outside Studio.','revision_conflict',409)
            try:row=hub.edit(r['file_id'],d['base_revision'],d['source'])
            except hub.Conflict as exc:nb._err(str(exc),'revision_conflict',409)
        with nodes._writer(path) as con:
            con.execute("UPDATE work_material_resource_publications SET state='published',published_revision=? WHERE resource_id=? AND draft_revision=?",(row['revision'],rid,d['revision']))
            # Keep monotonically increasing draft revision (and source) for audit/recovery.
            con.execute('UPDATE work_material_resource_drafts SET base_revision=?,base_sha=?,revision=revision+1,updated_at=? WHERE resource_id=? AND revision=?',(row['revision'],digest,nb._stamp(),rid,d['revision']))
        try:refresh_index({'id':owner,'resource':rid},path)
        except (nodes.NodeError,OSError):pass
        return {'fileRevision':row['revision'],'sha':digest,'draftRevision':d['revision']+1}

def refresh_index(body,path=None):
    """Explicit local index refresh; content is never executed or sent remotely."""
    d=detail({'id':body.get('id'),'resource':body.get('resource'),'revision':body.get('revision')},path)
    k=d['knowledge']
    with nodes._writer(path) as con:
        con.execute('INSERT OR IGNORE INTO work_material_resource_index VALUES(?,?,?,?,?,?)',(d['id'],d['viewRevision'],d['sha'],k['text'],k['status'],nb._stamp()))
    return {'id':d['id'],'revision':d['viewRevision'],'sha':d['sha'],'status':k['status']}

def pin(body,path=None):
    r,assoc=_access(body.get('id'),body.get('resource'),path)
    revision=body.get('revision')
    if type(revision) is not int or revision<1:nb._err('Invalid resource revision')
    if assoc['pinnedRevision'] is not None and revision!=assoc['pinnedRevision']:
        nb._err('Material is pinned to different revision','resource_read_only',403)
    with LOCK,hub._lock:
        row,src,sha=_inspect(r['file_id'],revision)
        hub._preserve(src,sha)
        with hub._db() as con:
            con.execute('INSERT OR IGNORE INTO resource_version_pins VALUES(?,?,?)',(r['file_id'],r['id'],revision))
            con.execute('UPDATE versions SET locked=1 WHERE file_id=? AND revision=?',(r['file_id'],revision))
    return {'id':r['id'],'revision':revision,'sha':sha}

def search(params,path=None):
    """Bounded local static extraction; caller explicitly selects one or more node scopes."""
    raw=params.get('ids') or params.get('id') or ''
    ids=list(dict.fromkeys(raw.split(',')))
    q=(params.get('q') or '').strip().casefold()
    if not q or len(q)>150 or not 1<=len(ids)<=12:nb._err('Select 1–12 scopes and enter search text')
    hits=[];seen=set()
    for owner in ids:
        for resource in listing({'id':owner},path)['items']:
            if not resource['registered'] or resource['archived'] or resource['id'] in seen:continue
            seen.add(resource['id'])
            try:d=detail({'id':owner,'resource':resource['id']},path)
            except nodes.NodeError:continue
            text=d['knowledge']['text'];idx=text.casefold().find(q)
            if idx>=0 or q in d['title'].casefold():
                hits.append({'id':d['id'],'ownerId':owner,'title':d['title'],'revision':d['viewRevision'],'sha':d['sha'],'excerpt':text[max(0,idx-100):max(0,idx)+250]})
            if len(hits)>=50:return {'items':hits,'truncated':True}
    return {'items':hits,'truncated':False}

def note_options(params,path=None):
    owner=params.get('id')
    with nodes._reader(path) as con:
        _,root=nb._node(con,owner)
        index=nodes._Index(con)
        scope=[i for i in index.rows if index.chain(i) and index.chain(i)[0]==root]
    items=[];seen=set()
    for i in [owner]+[x for x in scope if x!=owner]:
        try:rows=listing({'id':i},path)['items']
        except nodes.NodeError:continue
        for r in rows:
            if not r['registered'] or r['archived'] or r['id'] in seen:continue
            seen.add(r['id'])
            items.append({'id':r['id'],'title':r['title'],'ownerId':i,'revision':r['pinnedRevision'] or r['fileRevision'],'pinned':r['pinnedRevision'] is not None})
    return {'items':sorted(items,key=lambda r:r['title'].casefold())}

def rebase_draft(body,path=None):
    """Explicit manual merge or discard-to-current, never overwrites the original."""
    rid=body.get('resource')
    with LOCK:
        r,_=_access(body.get('id'),rid,path,True)
        row,source,sha=_read(r['file_id'])
        if body.get('fileRevision')!=row['revision'] or body.get('fileSha')!=sha:
            nb._err('Current file changed again; reload and compare','revision_conflict',409)
        merged=body.get('source')
        if not isinstance(merged,str) or len(merged.encode())>LIMIT:nb._err('Invalid merged source')
        with nodes._writer(path) as con:
            draft=con.execute('SELECT * FROM work_material_resource_drafts WHERE resource_id=?',(rid,)).fetchone()
            if not draft or draft['revision']!=body.get('draftRevision'):nb._err('Draft changed','revision_conflict',409)
            con.execute("""CREATE TABLE IF NOT EXISTS work_material_resource_draft_history(
                resource_id TEXT NOT NULL,revision INTEGER NOT NULL,base_revision INTEGER NOT NULL,
                base_sha TEXT NOT NULL,source TEXT NOT NULL,created_at TEXT NOT NULL,
                PRIMARY KEY(resource_id,revision))""")
            con.execute('INSERT OR IGNORE INTO work_material_resource_draft_history VALUES(?,?,?,?,?,?)',(rid,draft['revision'],draft['base_revision'],draft['base_sha'],draft['source'],nb._stamp()))
            rev=draft['revision']+1
            con.execute('UPDATE work_material_resource_drafts SET base_revision=?,base_sha=?,source=?,revision=?,updated_at=? WHERE resource_id=?',(row['revision'],sha,merged,rev,nb._stamp(),rid))
        return {'draftRevision':rev,'baseRevision':row['revision'],'baseSha':sha}

def metadata(body,path=None):
    r,_=_access(body.get('id'),body.get('resource'),path)
    assoc=_visible(body.get('id'),path)[r['file_id']]
    if assoc['inherited'] or assoc['pinnedRevision'] is not None:nb._err('Edit metadata at owner','resource_read_only',403)
    title=body.get('title',r['title']);desc=body.get('description',r['description'])
    archived=body.get('archived',bool(r['archived']))
    if not isinstance(title,str) or not title.strip() or len(title)>200 or not isinstance(desc,str) or len(desc)>3000 or type(archived) is not bool:nb._err('Invalid resource metadata')
    with nodes._writer(path) as con:
        cur=con.execute(f'UPDATE {TABLE} SET title=?,description=?,archived=?,revision=revision+1 WHERE id=? AND revision=?',(title.strip(),desc,int(archived),r['id'],body.get('baseRevision')))
        if cur.rowcount!=1:nb._err('Resource metadata conflict','revision_conflict',409)
    return {'id':r['id']}
