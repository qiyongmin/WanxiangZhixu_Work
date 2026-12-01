"""V5 independent business-version organization. No file bytes or legacy links rewritten."""
from __future__ import annotations
import contextlib
import hashlib
import json
import os
import re
import time
import uuid
from pathlib import Path
import file_hub as hub
import work_hub_nodes as nodes
import work_material_storage as storage

def schema(con):
    con.execute("""CREATE TABLE IF NOT EXISTS document_families(
        family_id TEXT PRIMARY KEY,l1_id TEXT NOT NULL,title TEXT NOT NULL,
        match_key TEXT NOT NULL,revision INTEGER NOT NULL DEFAULT 1,
        UNIQUE(l1_id,match_key))""")
    con.execute("""CREATE TABLE IF NOT EXISTS document_family_members(
        l1_id TEXT NOT NULL,file_id TEXT NOT NULL,family_id TEXT NOT NULL,
        version_label TEXT NOT NULL,normalized_version TEXT NOT NULL,
        PRIMARY KEY(l1_id,file_id),FOREIGN KEY(family_id) REFERENCES document_families(family_id))""")
    con.execute("""CREATE TABLE IF NOT EXISTS document_family_exclusions(
        l1_id TEXT NOT NULL,file_id TEXT NOT NULL,PRIMARY KEY(l1_id,file_id))""")
    con.execute("""CREATE TABLE IF NOT EXISTS document_family_redirects(
        from_id TEXT PRIMARY KEY,to_id TEXT NOT NULL,l1_id TEXT NOT NULL)""")
    con.execute("""CREATE TABLE IF NOT EXISTS family_audit(
        id TEXT PRIMARY KEY,family_id TEXT,operation TEXT NOT NULL,detail TEXT NOT NULL,at REAL NOT NULL)""")

def version_key(label):
    if not isinstance(label,str) or not re.fullmatch(r"[vV]\d{1,9}(?:\.\d{1,9}){0,7}",label):
        raise nodes.NodeError("Business version must be V1 or V1.2 etc.",code="invalid_version")
    parts=[int(x) for x in label[1:].split(".")]
    while len(parts)>1 and parts[-1]==0:parts.pop()
    return tuple(parts)

def normalized(label):return ".".join(map(str,version_key(label)))
def _error(message,code="family_conflict",status=409):
    raise nodes.NodeError(message,code=code,status=status)
def _audit(con,fid,op,detail):
    con.execute("INSERT INTO family_audit VALUES(?,?,?,?,?)",(uuid.uuid4().hex,fid,op,json.dumps(detail,ensure_ascii=False),time.time()))

def _inventory(con,root):
    # Only explicit associations to active nodes under the same L1 qualify.
    ids={r[0] for r in con.execute("""WITH RECURSIVE tree(id) AS (
        SELECT id FROM records WHERE id=? AND deleted_at IS NULL
        UNION SELECT r.id FROM records r JOIN tree t ON r.parent_id=t.id WHERE r.deleted_at IS NULL
    ) SELECT id FROM tree""",(root,))}
    titles={r["id"]:r["title"] for r in con.execute("SELECT id,title FROM records WHERE deleted_at IS NULL") if r["id"] in ids}
    refs={}
    for row in con.execute("""SELECT l.source_id,m.data FROM links l JOIN records m ON m.id=l.target_id
        WHERE m.kind='material' AND m.deleted_at IS NULL AND l.relation='reference'"""):
        if row["source_id"] not in ids:continue
        fid=json.loads(row["data"]).get("fileId")
        if fid:refs.setdefault(fid,set()).add(row["source_id"])
    with contextlib.closing(hub._db()) as h:
        for row in h.execute("SELECT file_id,target_id FROM links WHERE relation!='note-image'"):
            if row["target_id"] in ids:refs.setdefault(row["file_id"],set()).add(row["target_id"])
        out={}
        for fid,owners in refs.items():
            row=h.execute("SELECT * FROM files WHERE id=? AND deleted=0",(fid,)).fetchone()
            if not row:continue
            name=Path(row["path"]).name
            base,label=hub._business_identity(name)
            doc=h.execute("SELECT display_name,business_version FROM documents WHERE file_id=?",(fid,)).fetchone()
            if doc and doc["business_version"]:base,label=doc["display_name"],doc["business_version"]
            try:key=normalized(label) if label else None
            except nodes.NodeError:key=None
            out[fid]={"fileId":fid,"name":name,"base":base,"matchKey":base.casefold(),
                      "version":label if key else None,"normalized":key,"revision":row["revision"],
                      "missing":hub.source_missing(row),"owners":sorted(owners),"ownerTitles":{owner:titles.get(owner,owner) for owner in owners}}
        return out

def _stored(con,root):
    exists=con.execute("SELECT 1 FROM sqlite_master WHERE name='document_families' AND type='table'").fetchone()
    if not exists:return [],[],set()
    families=[dict(r) for r in con.execute("SELECT * FROM document_families WHERE l1_id=?",(root,))]
    members=[dict(r) for r in con.execute("SELECT * FROM document_family_members WHERE l1_id=?",(root,))]
    excluded={r[0] for r in con.execute("SELECT file_id FROM document_family_exclusions WHERE l1_id=?",(root,))}
    return families,members,excluded

def _state(con,node):
    root=storage._owner(con,node)["id"]
    inventory=_inventory(con,root)
    families,members,excluded=_stored(con,root)
    assigned={m["file_id"]:m for m in members}
    buckets={}
    for file in inventory.values():
        if file["version"] and not file["missing"] and file["fileId"] not in assigned and file["fileId"] not in excluded:
            buckets.setdefault(file["matchKey"],[]).append(file)
    redirects={}
    if con.execute("SELECT 1 FROM sqlite_master WHERE name='document_family_redirects'").fetchone():
        redirects={r["from_id"]:r["to_id"] for r in con.execute("SELECT * FROM document_family_redirects WHERE l1_id=?",(root,))}
    def terminal(fid):
        seen=set()
        while fid in redirects and fid not in seen:
            seen.add(fid);fid=redirects[fid]
        return fid
    result=[]
    for f in families:
        if f["family_id"] in redirects:continue
        files=[]
        for m in members:
            if m["family_id"]!=f["family_id"] or m["file_id"] not in inventory:continue
            files.append(dict(inventory[m["file_id"]],version=m["version_label"],normalized=m["normalized_version"]))
        files.sort(key=lambda x:version_key(x["version"]),reverse=True)
        result.append({"id":f["family_id"],"title":f["title"],"revision":f["revision"],"matchKey":f["match_key"],"members":files})
    candidates=[]
    by_id={f["id"]:f for f in result}
    by_key={f["match_key"]:by_id[terminal(f["family_id"])] for f in families if terminal(f["family_id"]) in by_id}
    for key,files in buckets.items():
        existing=by_key.get(key)
        if existing or len(files)>1:
            candidates.append({"matchKey":key,"title":files[0]["base"],"familyId":existing["id"] if existing else None,
                               "revision":existing["revision"] if existing else None,"files":files})
    return {"l1Id":root,"families":result,"candidates":candidates,"inventory":inventory,
            "redirects":{k:terminal(k) for k in redirects}}

def listing(params,path=None):
    with nodes._reader(path) as con:
        try:result=_state(con,params.get("id"))
        except ValueError as exc:
            # Legacy standalone Action has no eligible L1; ordinary Library remains available.
            if str(exc)!="Work item is not under an L1":raise
            return {"l1Id":None,"eligible":False,"families":[],"candidates":[],"redirects":{}}
    result.pop("inventory")
    result["eligible"]=True
    return result

def _add_members(con,root,family,files,inventory,*,labels=None):
    labels=labels or {}
    # Deleted or unlinked historical members are retained but are not active version occupants.
    with contextlib.closing(hub._db()) as h:
        active={r[0] for r in h.execute("SELECT id FROM files WHERE deleted=0")}
    occupied={m["normalized_version"] for m in con.execute("SELECT * FROM document_family_members WHERE family_id=?",(family,)) if m["file_id"] in active}
    for fid in files:
        file=inventory.get(fid)
        if not file or file["missing"]:_error("File unavailable in this L1","family_file_unavailable")
        label=labels.get(fid) or file["version"]
        key=normalized(label)
        if key in occupied:_error("Business version already exists in this family","business_version_conflict")
        if con.execute("SELECT 1 FROM document_family_members WHERE l1_id=? AND file_id=?",(root,fid)).fetchone():
            _error("File already belongs to a family")
        con.execute("INSERT INTO document_family_members VALUES(?,?,?,?,?)",(root,fid,family,label,key))
        con.execute("DELETE FROM document_family_exclusions WHERE l1_id=? AND file_id=?",(root,fid))
        occupied.add(key)

def delete_family(body,path=None,*,preflight=False):
    """Entire L1 family, never a partial subset inferred from the current gallery."""
    import work_hub_store as store
    if not preflight and os.environ.get("KBW_MATERIALS_V5_FAMILIES","1")=="0":_error("Document Family changes paused","feature_disabled",503)
    with store._lock,hub._lock:
        with nodes._reader(path) as con:
            state=_state(con,body.get("id"))
            f=next((x for x in state["families"] if x["id"]==body.get("familyId")),None)
            if not f or f["revision"]!=body.get("baseRevision"):_error("Family changed; refresh","revision_conflict")
            rows=con.execute("SELECT file_id FROM document_family_members WHERE family_id=?",(f["id"],)).fetchall()
        with contextlib.closing(hub._db()) as h:
            active=[hub._file(r["file_id"],h) for r in rows if h.execute("SELECT 1 FROM files WHERE id=? AND deleted=0",(r["file_id"],)).fetchone()]
            items=[(r["id"],r["revision"],False) for r in active]
        if not items:_error("No active family members")
        if not preflight:
            supplied=body.get("files")
            expected=[{"id":fid,"revision":rev} for fid,rev,_ in items]
            if not isinstance(supplied,list) or sorted(supplied,key=lambda r:r.get("id",""))!=sorted(expected,key=lambda r:r["id"]):
                _error("Family impact changed; refresh","revision_conflict")
        try:
            result=hub.delete_sources_and_links(items,confirm=body.get("confirm") is True,path=path,preflight=preflight,family_id=f["id"],family_revision=f["revision"],impact_token=body.get("impactToken"))
        except hub.Conflict as exc:_error(str(exc),exc.code or "family_delete_conflict")
        if preflight:
            names={r["id"]:Path(r["path"]).name for r in active}
            return {"familyId":f["id"],"revision":f["revision"],"impactToken":hashlib.sha256(json.dumps(sorted((r["id"],r["fingerprint"]) for r in result)).encode()).hexdigest(),"files":[dict(x,name=names[x["id"]],revision=next(rev for fid,rev,_ in items if fid==x["id"])) for x in result]}
        return {"familyId":f["id"],"deleted":result}

def change(body,path=None):
    if body.get("operation")=="delete-impact":return delete_family(body,path,preflight=True)
    if body.get("operation")=="delete-family":return delete_family(body,path)
    if os.environ.get("KBW_MATERIALS_V5_FAMILIES","1")=="0":_error("Document Family changes paused","feature_disabled",503)
    node=body.get("id")
    op=body.get("operation")
    if body.get("confirm") is not True:_error("Explicit confirmation required")
    with nodes._writer(path) as con,hub._lock:
        schema(con)
        state=_state(con,node)
        if storage._owner(con,node)["deleted_at"]:_error("L1 unavailable")
        root=state["l1Id"];inventory=state["inventory"]
        families={f["id"]:f for f in state["families"]}
        files=body.get("fileIds",[])
        if not isinstance(files,list) or len(files)>200 or len(set(files))!=len(files) or any(not isinstance(f,str) or f not in inventory for f in files):
            _error("Invalid files for this L1","invalid_files",400)
        family=body.get("familyId")
        if op=="exclude":
            for fid in files:
                con.execute("INSERT OR IGNORE INTO document_family_exclusions VALUES(?,?)",(root,fid))
            _audit(con,None,op,{"files":files})
        elif op=="confirm":
            key=body.get("matchKey")
            candidate=next((c for c in state["candidates"] if c["matchKey"]==key),None)
            if not candidate or not files or not set(files)<=set(f["fileId"] for f in candidate["files"]):
                _error("Candidate changed; refresh")
            family=candidate["familyId"]
            if family:
                if body.get("baseRevision")!=candidate["revision"]:_error("Family changed; refresh","revision_conflict")
            else:
                if len(files)<2:_error("Select at least two files to confirm a new family")
                family="family_"+uuid.uuid4().hex
                con.execute("INSERT INTO document_families VALUES(?,?,?,?,1)",(family,root,candidate["title"],key))
            labels=body.get("labels") or {}
            if not isinstance(labels,dict) or not set(labels)<=set(files):_error("Invalid version labels","invalid_version",400)
            _add_members(con,root,family,files,inventory,labels=labels)
            con.execute("UPDATE document_families SET revision=revision+1 WHERE family_id=?",(family,))
            _audit(con,family,op,{"files":files})
        elif op=="copy-links":
            f=families.get(family)
            if not f or body.get("baseRevision")!=f["revision"]:_error("Family changed; refresh","revision_conflict")
            source=body.get("sourceFileId")
            if len(files)!=1 or source==files[0] or not {source,files[0]}<={m["fileId"] for m in f["members"]}:
                _error("Choose two independent members of this family")
            target=files[0]
            if inventory[target]["missing"] or inventory[source]["missing"]:_error("Source or target is missing")
            owners=body.get("ownerIds")
            if not isinstance(owners,list) or not owners or len(owners)>100 or not set(owners)<=set(inventory[source]["owners"]):
                _error("Choose source associations explicitly")
            from work_hub_store import _serialize
            nodes._material_meta_schema(con)
            for owner in dict.fromkeys(owners):
                row=nodes._row_or_404(con,owner)
                if row["archived_at"]:_error("Archived work item cannot receive new associations")
                if owner in inventory[target]["owners"]:continue
                mid,_=nodes.add_material_tx(con,_serialize(row),{"type":"file","fileId":target,"title":inventory[target]["name"]},actor=nodes.ACTOR,source="shell:material-family-copy-links")
                if body.get("copyMetadata") is True:
                    existing=None
                    for r in con.execute("""SELECT m.id,m.data FROM links l JOIN records m ON m.id=l.target_id
                        WHERE l.source_id=? AND m.kind='material' AND m.deleted_at IS NULL AND l.relation='reference'""",(owner,)):
                        if json.loads(r["data"]).get("fileId")==source:existing=r["id"];break
                    meta=con.execute("SELECT purpose,description FROM material_assoc_meta WHERE node_id=? AND ref_kind=? AND ref_id=?",(owner,"material" if existing else "hub",existing or source)).fetchone()
                    if meta:con.execute("INSERT INTO material_assoc_meta VALUES(?,?,?,?,?,datetime('now'))",(owner,"material",mid,meta["purpose"],meta["description"]))
            if body.get("copyTags") is True:
                # Tags are global file metadata. Explicit opt-in; union, not replacement.
                con.execute("ATTACH DATABASE ? AS file_catalog",(str(hub.DB),))
                tags={r[0] for r in con.execute("SELECT tag FROM file_catalog.tags WHERE file_id IN (?,?)",(source,target))}
                if len(tags)>30:_error("Combined global Tags exceed the 30-tag limit")
                con.executemany("INSERT OR IGNORE INTO file_catalog.tags(file_id,tag) VALUES(?,?)",[(target,tag) for tag in sorted(tags)])
            _audit(con,family,op,{"source":source,"target":target,"owners":owners,"copyMetadata":body.get("copyMetadata") is True,"copyTags":body.get("copyTags") is True})
        elif op in ("merge","split","move"):
            f=families.get(family)
            if not f or body.get("baseRevision")!=f["revision"]:_error("Family changed; refresh","revision_conflict")
            if body.get("linkPolicy")!="preserve" and not (op=="merge" and body.get("linkPolicy")=="redirect"):
                _error("Explicit dynamic link policy required")
            source_members=[dict(r) for r in con.execute("SELECT * FROM document_family_members WHERE family_id=?",(family,))]
            if op=="split":
                if not files or not set(files)<{m["file_id"] for m in source_members}:_error("Split must leave members in original family")
                title=body.get("title","").strip()
                if not 0<len(title)<=200:_error("Invalid family title","invalid_title",400)
                target="family_"+uuid.uuid4().hex
                con.execute("INSERT INTO document_families VALUES(?,?,?,?,1)",(target,root,title,"manual:"+target))
            else:
                target=body.get("targetFamilyId")
                other=families.get(target)
                if not other or target==family or body.get("targetRevision")!=other["revision"]:_error("Target family changed; refresh","revision_conflict")
                if op=="merge":
                    if body.get("linkPolicy")!="redirect":_error("Merge requires redirect confirmation")
                    files=[m["file_id"] for m in source_members]
                elif not files or not set(files)<{m["file_id"] for m in source_members}:_error("Move must leave members in original family; otherwise merge")
            with contextlib.closing(hub._db()) as h:
                active={r[0] for r in h.execute("SELECT id FROM files WHERE deleted=0")}
            used={r["normalized_version"] for r in con.execute("SELECT * FROM document_family_members WHERE family_id=?",(target,)) if r["file_id"] in active}
            for member in source_members:
                if member["file_id"] not in files:continue
                key=member["normalized_version"]
                if member["file_id"] in active:
                    if key in used:_error("Target family contains the same business version","business_version_conflict")
                    used.add(key)
                con.execute("UPDATE document_family_members SET family_id=? WHERE l1_id=? AND file_id=?",(target,root,member["file_id"]))
            if op=="merge":con.execute("INSERT INTO document_family_redirects VALUES(?,?,?)",(family,target,root))
            con.execute("UPDATE document_families SET revision=revision+1 WHERE family_id IN (?,?)",(family,target))
            _audit(con,family,op,{"target":target,"files":files,"linkPolicy":body["linkPolicy"]})
        elif op in ("remove","rename","label"):
            f=families.get(family)
            if not f or body.get("baseRevision")!=f["revision"]:_error("Family changed; refresh","revision_conflict")
            if op=="rename":
                title=body.get("title","").strip()
                if not 0<len(title)<=200:_error("Invalid family title","invalid_title",400)
                con.execute("UPDATE document_families SET title=? WHERE family_id=?",(title,family))
            else:
                if len(files)!=1 or not any(m["fileId"]==files[0] for m in f["members"]):_error("File is not a family member")
                fid=files[0]
                if op=="remove":
                    con.execute("DELETE FROM document_family_members WHERE family_id=? AND file_id=?",(family,fid))
                    con.execute("INSERT OR IGNORE INTO document_family_exclusions VALUES(?,?)",(root,fid))
                else:
                    label=body.get("version")
                    key=normalized(label)
                    if any(m["fileId"]!=fid and m["normalized"]==key for m in f["members"]):_error("Business version already exists","business_version_conflict")
                    con.execute("UPDATE document_family_members SET version_label=?,normalized_version=? WHERE family_id=? AND file_id=?",(label,key,family,fid))
            con.execute("UPDATE document_families SET revision=revision+1 WHERE family_id=?",(family,))
            _audit(con,family,op,{"files":files})
        else:_error("Unknown family operation","invalid_request",400)
    return listing({"id":node},path)

def resolve(params,path=None):
    node=params.get("id");scope=params.get("scope","current")
    if scope not in ("current","l1"):_error("Invalid family scope","invalid_scope",400)
    state=listing({"id":node},path)
    requested=params.get("family")
    target=state["redirects"].get(requested,requested)
    f=next((f for f in state["families"] if f["id"]==target),None)
    if not f:_error("Family unavailable","family_not_found",404)
    visible=None
    if scope=="current":
        data=nodes.materials_view(node,path,max_results=None)
        visible={x.get("fileId") for key in ("items","inherited","fileHubRefs","inheritedFileHubRefs") for x in data.get(key,[])}
    files=[m for m in f["members"] if visible is None or m["fileId"] in visible]
    if not files:_error("No visible version","family_not_found",404)
    latest=files[0]
    if latest["missing"]:_error("Latest source is missing; resolve it before opening","source_missing")
    return {"familyId":f["id"],"scope":scope,"latest":latest}
