"""User-triggered, allowlisted public GitHub update preview. Never overwrites active files."""
from __future__ import annotations
import difflib
import hashlib
import json
import re
from urllib.parse import urlsplit,quote
import work_resources as store
import work_resource_import as importer

def fingerprint(files):
    return hashlib.sha256(json.dumps({p:hashlib.sha256(store._bytes(v)).hexdigest()
        for p,v in sorted(files.items())},sort_keys=True,separators=(",",":")).encode()).hexdigest()

def origin(source,requested_ref):
    repo=source.get("repository")
    path=source.get("path","")
    ref=source.get("ref","HEAD")
    if repo and source.get('type') not in ('github','url'):
        raise store.ResourceError('upstream_provider_unsupported',422)
    if not repo:
        uri=source.get("uri") or source.get("url")
        if not isinstance(uri,str):
            raise store.ResourceError("upstream_source_unknown",422)
        importer._repo_archive(uri) # validates host/path before parsing
        p=urlsplit(uri)
        if p.hostname!="github.com":
            raise store.ResourceError("upstream_provider_unsupported",422)
        parts=[x for x in p.path.split("/") if x]
        repo="/".join(parts[:2]).removesuffix(".git")
        if len(parts)>2:ref=parts[3];path="/".join(parts[4:])
    if not isinstance(repo,str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+",repo) or any(p in (".","..") for p in repo.split("/")):
        raise store.ResourceError("upstream_provider_unsupported",422)
    # Pinned import commits remain provenance; manual updates default to repository HEAD.
    ref=requested_ref or ("HEAD" if re.fullmatch(r"[a-fA-F0-9]{7,40}",str(ref)) else ref)
    if not isinstance(ref,str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,128}",ref) or ref in (".",".."):
        raise store.ResourceError("invalid_upstream_ref")
    if path:
        store._clean_path(path)
        if not all(re.fullmatch(r"[A-Za-z0-9_.-]+",p) for p in path.split("/")):
            raise store.ResourceError("unsupported_upstream_path")
    return repo,ref,path

def _merge_text(base,local,remote):
    if not all(isinstance(v,str) for v in (base,local,remote)):
        return None
    if sum(map(len,(base,local,remote)))>300000:return None
    lines=base.splitlines(keepends=True)
    if max(map(lambda s:len(s.splitlines()),(base,local,remote)))>3000:return None
    def edits(other):
        b=other.splitlines(keepends=True)
        return [(i,j,b[x:y]) for op,i,j,x,y in difflib.SequenceMatcher(None,lines,b,autojunk=False).get_opcodes() if op!="equal"]
    a,b=edits(local),edits(remote)
    for i,j,x in a:
        for k,l,y in b:
            if (i,j,x)==(k,l,y):continue
            if max(i,k)<min(j,l) or (i==j and k<=i<=l) or (k==l and i<=k<=j):
                return None
    merged=list(lines)
    unique=[]
    for edit in a+b:
        if edit not in unique:unique.append(edit)
    for i,j,value in sorted(unique,key=lambda e:(e[0],e[1]),reverse=True):
        merged[i:j]=value
    return "".join(merged)

def differences(base,local,upstream):
    result=[];changes={}
    for path in sorted(set(local)|set(upstream)|(set(base) if base is not None else set())):
        old=base.get(path) if base is not None else None
        l=local.get(path);r=upstream.get(path)
        if l==r:continue
        proposed=r
        if base is None:status="two_way"
        elif r==old:status="local"
        elif l==old:status="upstream"
        else:
            merged=_merge_text(old,l,r)
            if merged is None:status="conflict"
            else:status="merged";proposed=merged
        result.append({"path":path,"status":status,"change":"added" if l is None else "removed" if r is None else "modified",
            "localText":l[:12000] if isinstance(l,str) else None,
            "upstreamText":r[:12000] if isinstance(r,str) else None})
        if status!="local":changes[path]=proposed
    return result,changes

def ensure(db):
    db.execute("""CREATE TABLE IF NOT EXISTS skill_upstream_candidates (
       id TEXT PRIMARY KEY, resource_id TEXT NOT NULL, resource_revision INTEGER NOT NULL,
       draft_revision INTEGER NOT NULL, version_id TEXT, local_digest TEXT NOT NULL,
       upstream TEXT NOT NULL, proposed TEXT NOT NULL, source TEXT NOT NULL, created TEXT NOT NULL,
       baseline TEXT)""")
    db.execute("""CREATE TABLE IF NOT EXISTS skill_upstream_baseline (
       resource_id TEXT PRIMARY KEY, files TEXT NOT NULL, source TEXT NOT NULL)""")

def current(info):
    if info["draft"]:return info["draft"],info["draft"]["revision"],info["draft"].get("base_version")
    if not info["versions"]:raise store.ResourceError("no_skill_version",422)
    v=store.version_detail(info["versions"][0]["id"])
    return v,0,v["id"]

def check(body):
    rid=store._id(body.get("resourceId"))
    info=store.detail(rid)
    if info["type"]!="skill":raise store.ResourceError("not_a_skill",422)
    item,rev,vid=current(info)
    source=item["source"]
    repo,ref,path=origin(source,body.get("ref"))
    # Request a public commit SHA, then download the exact immutable archive.
    metadata=importer._download("https://api.github.com/repos/"+repo+"/commits/"+quote(ref,safe=""))
    try:commit=json.loads(metadata)["sha"]
    except (ValueError,TypeError,KeyError):raise store.ResourceError("upstream_commit_unavailable",503) from None
    if not isinstance(commit,str) or not re.fullmatch(r"[a-f0-9]{40}",commit):
        raise store.ResourceError("upstream_commit_unavailable",503)
    uri="https://github.com/"+repo+"/tree/"+commit+("/"+path if path else "")
    imported=importer.preview({"sourceType":"url","source":uri})
    upstream=imported["files"]
    local=item["files"]
    with store._db() as db:
        ensure(db)
        row=db.execute("SELECT files FROM skill_upstream_baseline WHERE resource_id=?",(rid,)).fetchone()
    base=json.loads(row[0]) if row else None
    if base is None:
        expected=source.get("sourceDigest")
        if expected and fingerprint(local)==expected:base=local
        elif expected:
            for v in info["versions"]:
                candidate=store.version_detail(v["id"])["files"]
                if fingerprint(candidate)==expected:base=candidate;break
    # Importers may have bundled a repository-level license outside the Skill subdir.
    # Preserve it unless the new archive actually contains a replacement.
    for name in ("LICENSE","LICENSE.md","LICENSE.txt","COPYING"):
        if name in local and name not in upstream:
            upstream[name]=local[name]
    rows,proposed=differences(base,local,upstream)
    candidate_id=store.uid()
    source_next={**source,"repository":repo,"upstreamRef":ref,"upstreamCommit":commit,"path":path,
                 "lastUpstreamCheck":store.now()}
    with store._db() as db:
        ensure(db)
        db.execute("DELETE FROM skill_upstream_candidates WHERE resource_id=?",(rid,))
        db.execute("INSERT INTO skill_upstream_candidates VALUES(?,?,?,?,?,?,?,?,?,?,?)",
          (candidate_id,rid,info["revision"],rev,vid,fingerprint(local),json.dumps(upstream),json.dumps(proposed),json.dumps(source_next),store.now(),json.dumps(base) if base is not None else None))
        store._audit(db,"skill_upstream_checked",rid,detail="Public upstream checked; no local changes")
    return {"candidateId":candidate_id,"commit":commit,"ref":ref,"repository":repo,
            "comparison":"three_way" if base is not None else "two_way","changes":rows}

def merge(body):
    rid=store._id(body.get("resourceId"));cid=store._id(body.get("candidateId"))
    selected=body.get("paths")
    if not isinstance(selected,list) or not selected or len(selected)>store.MAX_FILES or not all(isinstance(x,str) for x in selected):
        raise store.ResourceError("invalid_upstream_selection")
    info=store.detail(rid);item,rev,vid=current(info)
    with store._db() as db:
        ensure(db)
        row=db.execute("SELECT * FROM skill_upstream_candidates WHERE id=? AND resource_id=?",(cid,rid)).fetchone()
    if not row or row["resource_revision"]!=info["revision"] or row["draft_revision"]!=rev or row["version_id"]!=vid or fingerprint(item["files"])!=row["local_digest"]:
        raise store.ResourceError("upstream_candidate_stale",409)
    proposed=json.loads(row["proposed"]);upstream=json.loads(row["upstream"])
    if any(p not in proposed for p in selected):raise store.ResourceError("invalid_upstream_selection")
    files=dict(item["files"])
    for p in selected:
        value=proposed[p]
        if value is None:files.pop(p,None)
        else:files[p]=value
    from work_project_skill_workspace import normalize
    _,dirs=normalize(files,item.get("directories",[]))
    source=json.loads(row["source"])
    with store._db() as db:
        ensure(db)
        db.execute("BEGIN IMMEDIATE")
        resource=db.execute("SELECT revision FROM resources WHERE id=?",(rid,)).fetchone()
        candidate=db.execute("SELECT 1 FROM skill_upstream_candidates WHERE id=?",(cid,)).fetchone()
        draft=db.execute("SELECT id,revision FROM drafts WHERE resource_id=?",(rid,)).fetchone()
        latest=db.execute("SELECT id FROM versions WHERE resource_id=? ORDER BY sequence DESC LIMIT 1",(rid,)).fetchone()
        if not candidate or not resource or resource[0]!=info["revision"] or (draft["revision"] if draft else 0)!=rev or (draft and draft["id"]!=item["id"]) or (not draft and (not latest or latest[0]!=vid)):
            raise store.ResourceError("upstream_candidate_stale",409)
        from work_skill_studio import record_removed_files
        record_removed_files(db,rid,item,files,dirs)
        if draft:
            draft_id=draft["id"]
            db.execute("UPDATE drafts SET files=?,source=?,revision=revision+1,updated=? WHERE id=?",
                (json.dumps(files),json.dumps(source),store.now(),draft_id))
        else:
            draft_id=store.uid()
            db.execute("INSERT INTO drafts VALUES(?,?,1,?,?,?,?)",(draft_id,rid,json.dumps(files),json.dumps(source),vid,store.now()))
        db.execute("INSERT OR REPLACE INTO skill_studio_directories VALUES(?,?)",(draft_id,json.dumps(dirs)))
        # A partial merge updates only accepted upstream baselines; unknown base
        # remains a two-way comparison until a complete upstream baseline exists.
        previous=db.execute("SELECT files FROM skill_upstream_baseline WHERE resource_id=?",(rid,)).fetchone()
        if previous or row["baseline"] is not None or set(selected)==set(proposed):
            baseline=json.loads(previous[0]) if previous else json.loads(row["baseline"]) if row["baseline"] is not None else dict(upstream)
            for p in selected:
                if p in upstream:baseline[p]=upstream[p]
                else:baseline.pop(p,None)
            db.execute("INSERT OR REPLACE INTO skill_upstream_baseline VALUES(?,?,?)",(rid,json.dumps(baseline),json.dumps(source)))
        db.execute("UPDATE resources SET revision=revision+1,updated=? WHERE id=?",(store.now(),rid))
        db.execute("DELETE FROM skill_upstream_candidates WHERE id=?",(cid,))
        store._audit(db,"skill_upstream_merged_draft",rid,detail="Selected upstream changes saved to draft")
    return store.detail(rid)
