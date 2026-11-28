import { useEffect, useRef, useState } from 'react';
import { get, post } from '../../lib/api';
import { invalidate, useQuery } from '../../lib/queryCache';
import { describeError } from '../../lib/errors';
import { navigate, nodePath, useAppPath } from '../../lib/router';
import { hasUnsavedDraft, notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import type { NodeDTO } from '../../lib/types';
import { MaterialsExplorerV3 } from './MaterialsExplorerV3';
import { PreviewContent } from '../preview/PreviewDrawer';
import { OpenStorageLocation } from '../preview/OpenStorageLocation';
import { Icon } from '../icons';
import './materials-v40.css';
import { ResourcePackageStudio } from './ResourcePackageStudio';
import { afterWrite } from '../../lib/nodeData';
import type { NodeResult } from '../../lib/types';

type Resource={id:string|null;fileId:string;title:string;name:string;description:string;registered:boolean;archived:boolean;inherited:boolean;sourceNodeId:string;sourceTitle:string;pinnedRevision?:number;fileRevision:number;registryRevision:number;size:number};
type Detail={id:string;fileId:string;title:string;name:string;description:string;revision:number;fileRevision:number;viewRevision:number;sha:string;source:string;size:number;sourceStatus:string;pinned:boolean;editable:boolean;draft:{base_revision:number;base_sha:string;source:string;revision:number}|null;history:{revision:number;sha:string;source:string}[];knowledge:{text:string;status:string}};
const resourcePath=(node:string,rid?:string)=>nodePath(node,'materials')+'?view=workspace'+(rid?'&resource='+encodeURIComponent(rid):'');
const refresh=()=>{invalidate('materials-v40-');invalidate('materials-v3:');invalidate('file-hub');};
const readState=(key:string):string[]=>{try{const data=JSON.parse(localStorage.getItem(key)||'[]');return Array.isArray(data)?data.filter(v=>typeof v==='string'&&/^res_[a-f0-9]{32}$/.test(v)).slice(0,20):[];}catch{return [];}};
const saveState=(key:string,ids:string[])=>{try{localStorage.setItem(key,JSON.stringify(ids.slice(0,20)));}catch{/* optional */}};

export function MaterialsWorkspaceV4({node}:{node:NodeDTO}){
  const path=useAppPath();
  const params=new URLSearchParams(path.split('?')[1]??'');
  const ready=useQuery<{ready:boolean}>('materials-v40-status',s=>get('materials-v40-status',{}, {signal:s}));
  const workspace=params.get('view')==='workspace'||Boolean(params.get('resource'));
  if(!ready.data?.ready)return <MaterialsExplorerV3 node={node}/>;
  return <section className="materials-v40">
    <div className="materials-v40-nav" role="navigation" aria-label="Materials views">
      <button className={'btn '+(!workspace?'btn-primary':'')} onClick={()=>navigate(nodePath(node.id,'materials'))}><Icon name="folder" size={16}/> Library</button>
      <button className={'btn '+(workspace?'btn-primary':'')} onClick={()=>navigate(resourcePath(node.id))}><Icon name="folder" size={16}/> Workspace</button>
      <span className="muted">Living Resources · V4</span>
    </div>
    {workspace?<Workspace key={node.id} node={node} selected={params.get('resource')} revision={params.get('revision')} packageMode={params.get('package')==='1'} packageRevision={params.get('packageRevision')}/>:<MaterialsExplorerV3 node={node}/>}
  </section>;
}
function Workspace({node,selected,revision,packageMode,packageRevision}:{node:NodeDTO;selected:string|null;revision:string|null;packageMode:boolean;packageRevision:string|null}){
  const list=useQuery<{items:Resource[]}>('materials-v40-list:'+node.id,s=>get('materials-v40-list',{id:node.id},{signal:s}));
  const key='kbw:materials-v4:tabs:'+node.id;
  const [tabs,setTabs]=useState(()=>readState(key));
  const [checked,setChecked]=useState<string[]>([]);
  const [favorites,setFavorites]=useState(()=>readState('kbw:materials-v4:favorites:'+node.id));
  const [search,setSearch]=useState('');
  const [showArchived,setShowArchived]=useState(false);
  const [collapsed,setCollapsed]=useState(false);
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const items=list.data?.items??[];
  useEffect(()=>{if(selected)setTabs(old=>old.includes(selected)?old:[...old,selected].slice(-20));},[selected]);
  useEffect(()=>saveState(key,tabs),[key,tabs]);
  const open=(rid:string)=>navigate(resourcePath(node.id,rid));
  const register=async(r:Resource)=>{
    setBusy(true);setError('');
    try{const x=await post<{id:string}>('materials-v40-register',{id:node.id,fileId:r.fileId});refresh();open(x.id);}
    catch(e){setError(describeError(e));}finally{setBusy(false);}
  };
  const registerChecked=async()=>{
    setBusy(true);setError('');let last:string|undefined;
    try{for(const fid of checked){const r=await post<{id:string}>('materials-v40-register',{id:node.id,fileId:fid});last=r.id;}setChecked([]);if(last)open(last);}
    catch(e){setError(describeError(e));}finally{refresh();setBusy(false);}
  };
  const filter=(r:Resource)=>r.archived===showArchived&&(r.title+' '+r.name+' '+r.description).toLowerCase().includes(search.toLowerCase());
  const sorted=items.filter(filter).sort((a,b)=>Number(favorites.includes(b.id??''))-Number(favorites.includes(a.id??'')));
  const toggle=(rid:string)=>setFavorites(old=>{const next=old.includes(rid)?old.filter(x=>x!==rid):[...old,rid];saveState('kbw:materials-v4:favorites:'+node.id,next);return next;});
  const close=(rid:string)=>{if(rid===selected&&hasUnsavedDraft()){navigate(resourcePath(node.id));return;}setTabs(old=>old.filter(x=>x!==rid));if(rid===selected)navigate(resourcePath(node.id,tabs.find(x=>x!==rid)));};
  return <div className={'materials-v40-layout'+(collapsed?' is-collapsed':'')}>
    <aside className="materials-v40-explorer" aria-label="Resource Explorer">
      <div className="materials-v40-row"><strong>Resource Explorer</strong><button className="btn btn-icon" title="Collapse explorer" onClick={()=>setCollapsed(true)}><Icon name="panel-left" size={16}/></button></div>
      <input type="search" aria-label="Search Resources" value={search} onChange={e=>setSearch(e.target.value)} placeholder="Search resources…"/>
      <label><input type="checkbox" checked={showArchived} onChange={e=>setShowArchived(e.target.checked)}/> Archived resources</label>
      {list.status==='error'?<p role="alert">Cannot load resources.</p>:null}
      {error?<p role="alert">{error}</p>:null}
      <h4>Registered</h4>
      {sorted.filter(r=>r.registered).map(r=><div key={r.fileId} className={'materials-v40-resource'+(selected===r.id?' is-selected':'')}>
        <button className="materials-v40-item" onClick={()=>open(r.id!)}><strong>{r.title}</strong><small>Rev {r.pinnedRevision??r.fileRevision}{r.inherited?' · Inherited':''}</small></button>
        <button className="btn btn-icon" title="Toggle favorite" aria-label={'Favorite '+r.title} aria-pressed={favorites.includes(r.id!)} onClick={()=>toggle(r.id!)}>{favorites.includes(r.id!)?'★':'☆'}</button>
      </div>)}
      <h4>HTML candidates</h4>
      {checked.length?<button className="btn btn-primary" disabled={busy} onClick={()=>void registerChecked()}>Register selected ({checked.length})</button>:null}
      {sorted.filter(r=>!r.registered).map(r=><div key={r.fileId} className="materials-v40-candidate">
        <label><input type="checkbox" aria-label={'Select '+r.title} disabled={busy||r.inherited||Boolean(r.pinnedRevision)} checked={checked.includes(r.fileId)} onChange={e=>setChecked(old=>e.target.checked?[...old,r.fileId]:old.filter(x=>x!==r.fileId))}/> <strong>{r.title}</strong></label><small>{r.name} · Rev {r.fileRevision}</small>
        <button className="btn" disabled={busy||r.inherited||Boolean(r.pinnedRevision)} onClick={()=>void register(r)}>Register resource</button>
        {r.inherited?<small>Register at source level</small>:null}
      </div>)}
      {list.data&&sorted.length===0?<p className="muted">No matching HTML materials. Add an HTML file in Library.</p>:null}
    </aside>
    <main className="materials-v40-main">
      <div className="materials-v40-tabs">
        {collapsed?<button className="btn btn-icon" title="Show explorer" onClick={()=>setCollapsed(false)}><Icon name="chevron-right" size={16}/></button>:null}
        {tabs.filter(id=>items.some(r=>r.id===id)).map(id=><div key={id} className={selected===id?'is-selected':''}><button className="btn" onClick={()=>open(id)}>{items.find(r=>r.id===id)?.title}</button><button className="btn btn-icon" aria-label="Close resource tab" onClick={()=>close(id)}>×</button></div>)}
      </div>
      {selected?<ResourceEditor key={selected+':'+(revision??'latest')+':'+packageMode+':'+(packageRevision??'latest')} node={node} rid={selected} requestedRevision={revision} packageMode={packageMode} packageRevision={packageRevision}/>:<div className="materials-v40-empty"><Icon name="folder" size={32}/><p>Select a resource or register an existing HTML Material.</p></div>}
    </main>
  </div>;
}
function ResourceEditor({node,rid,requestedRevision,packageMode,packageRevision}:{node:NodeDTO;rid:string;requestedRevision:string|null;packageMode:boolean;packageRevision:string|null}){
  const revision=requestedRevision===null?undefined:Number(requestedRevision);
  const setRevision=(r:number|undefined)=>navigate(resourcePath(node.id,rid)+(r?'&revision='+r:''));
  const query=useQuery<Detail>('materials-v40-detail:'+node.id+':'+rid+':'+(revision??'latest'),s=>get('materials-v40-detail',{id:node.id,resource:rid,revision},{signal:s,timeoutMs:15000}));
  if(query.status==='error')return <p role="alert">Resource unavailable: {describeError(query.error)}</p>;
  if(!query.data)return <p>Loading resource…</p>;
  return <ResourceCanvas key={rid+':'+(revision??'latest')} node={node} value={query.data} revision={revision} onRevision={setRevision} packageMode={packageMode} packageRevision={packageRevision}/>;
}
function ResourceCanvas({node,value,revision,onRevision,packageMode,packageRevision}:{node:NodeDTO;value:Detail;revision?:number;onRevision:(r:number|undefined)=>void;packageMode:boolean;packageRevision:string|null}){
  const [mode,setMode]=useState<'Reader'|'Source'|'Split'|'AI View'|'History'|'Package'>(packageMode&&!value.pinned?'Package':'Reader');
  const [source,setSource]=useState(value.draft?.source??value.source);
  const [published,setPublished]=useState(value.source);
  const [base,setBase]=useState(value.draft?.base_revision??value.fileRevision);
  const [sha,setSha]=useState(value.draft?.base_sha??value.sha);
  const [draftRev,setDraftRev]=useState(value.draft?.revision??0);
  const [fileRev,setFileRev]=useState(value.fileRevision);
  const [dirty,setDirty]=useState(false);
  const [pending,setPending]=useState(false);
  const [error,setError]=useState('');
  const [notice,setNotice]=useState('');
  const [full,setFull]=useState(false);
  const [interactive,setInteractive]=useState(false);
  const [find,setFind]=useState(''),[replacement,setReplacement]=useState('');
  const sourceRef=useRef<HTMLTextAreaElement>(null);
  const refs=useRef({source,base,sha,draftRev,dirty,pending});
  refs.current={source,base,sha,draftRev,dirty,pending};
  const actionRef=useRef<()=>Promise<boolean>>(async()=>false);
  const request=useRef<Promise<boolean>|null>(null);
  const payload={id:node.id,resource:value.id};
  const saveDraft=async()=>{
    if(request.current)return request.current;
    const state=refs.current;
    if(!state.dirty)return true;
    setPending(true);setError('');
    const task=(async()=>{try{
      const data=await post<{draftRevision:number}>('materials-v40-draft-save',{...payload,source:state.source,baseRevision:state.base,baseSha:state.sha,draftRevision:state.draftRev},{timeoutMs:15000});
      setDraftRev(data.draftRevision);refs.current.draftRev=data.draftRevision;
      if(refs.current.source===state.source){refs.current.dirty=false;setDirty(false);}
      setNotice('Draft saved locally. Original unchanged.');
      return !refs.current.dirty;
    }catch(e){setError(describeError(e));return false;}finally{setPending(false);}})();
    request.current=task;try{return await task;}finally{request.current=null;notifyDraftChange();}
  };
  actionRef.current=saveDraft;
  useEffect(()=>registerEditor('materials-resource:'+value.id,{dirty:()=>refs.current.dirty||Boolean(request.current)||refs.current.pending,save:()=>actionRef.current(),discard:()=>{if(request.current||refs.current.pending)return false;refs.current.dirty=false;setDirty(false);notifyDraftChange();return true;}}),[value.id]);
  useEffect(()=>{notifyDraftChange();if(!dirty||pending||error)return;const t=window.setTimeout(()=>void actionRef.current(),1200);return()=>window.clearTimeout(t);},[source,dirty,pending,error]);
  const publish=async()=>{
    if(!value.editable||pending||!window.confirm('Publish this draft as a new File Hub revision? Original history will be preserved.'))return;
    if(!await saveDraft())return;
    const state=refs.current;if(!state.draftRev)return;
    setPending(true);setError('');
    try{const result=await post<{fileRevision:number;sha:string;draftRevision:number}>('materials-v40-publish',{...payload,draftRevision:state.draftRev},{timeoutMs:25000});
      setPublished(state.source);setBase(result.fileRevision);setSha(result.sha);setDraftRev(result.draftRevision);setFileRev(result.fileRevision);setNotice('Published Revision '+result.fileRevision);refresh();
    }catch(e){setError('Publish blocked; draft kept. '+describeError(e));}finally{setPending(false);}
  };
  const rebase=async(discard=false)=>{
    if(!value.editable||pending||!draftRev)return;
    if(!window.confirm(discard?'Reset draft to current original? Previous draft is preserved in local history.':'Use the reviewed draft against the latest original? The original is unchanged until Publish.'))return;
    if(dirty&&!await saveDraft())return;
    setPending(true);setError('');
    try{
      const latest=await get<Detail>('materials-v40-detail',{...payload});
      const result=await post<{draftRevision:number;baseRevision:number;baseSha:string}>('materials-v40-rebase',{...payload,draftRevision:refs.current.draftRev,fileRevision:latest.fileRevision,fileSha:latest.sha,source:discard?latest.source:refs.current.source},{timeoutMs:15000});
      setPublished(latest.source);setFileRev(latest.fileRevision);setBase(result.baseRevision);setSha(result.baseSha);setDraftRev(result.draftRevision);
      if(discard)setSource(latest.source);
      setDirty(false);setNotice('Draft based on Revision '+result.baseRevision+'. Original unchanged.');
    }catch(e){setError(describeError(e));}finally{setPending(false);}
  };
  const copy=async(pinned=false)=>{try{
    if(pinned)await post('materials-v40-pin',{...payload,revision:value.viewRevision===value.fileRevision?fileRev:value.viewRevision});
    const rev=revision??(pinned?(value.viewRevision===value.fileRevision?fileRev:value.viewRevision):value.pinned?value.viewRevision:undefined);
    await navigator.clipboard.writeText('/app'+resourcePath(node.id,value.id)+(rev?'&revision='+rev:''));
    setNotice(pinned?'Pinned link copied. Exact revision retained.':'Resource link copied for Notes or Quick Access.');
  }catch(e){setError(describeError(e));}};
  const quickAccess=async()=>{
    if(!window.confirm('Add this resource to the L1 Quick Access shortcuts?'))return;
    try{
      const data=await get<{lineage?:{id:string}[]}>('materials',{id:node.id});
      const rootId=data.lineage?.[0]?.id;
      if(!rootId)throw Error('Project root unavailable');
      const root=await get<NodeDTO>('node',{id:rootId});
      const target='/app'+resourcePath(node.id,value.id)+(revision?'&revision='+revision:'');
      if(revision)await post('materials-v40-pin',{...payload,revision});
      const items=root.resourceLinks??[];
      if(items.some(x=>x.target===target)){setNotice('Already in Quick Access.');return;}
      if(items.length>=24)throw Error('Quick Access has 24 shortcuts');
      const result=await post<NodeResult>('node-update',{id:rootId,baseRevision:root.revision,changes:{resourceLinks:[...items,{id:'shortcut-'+crypto.randomUUID().replace(/-/g,''),kind:'link',title:value.title.slice(0,120),target}]}});
      afterWrite(result.node);setNotice('Added to L1 Quick Access.');
    }catch(e){setError(describeError(e));}
  };
  const rename=async()=>{const title=window.prompt('Resource display name',value.title);if(!title?.trim())return;
    try{await post('materials-v40-metadata',{...payload,baseRevision:value.revision,title});refresh();}catch(e){setError(describeError(e));}};
  const setArchived=async()=>{if(dirty||pending)return;if(!window.confirm('Change registration archive state? Original file and history remain.'))return;
    try{await post('materials-v40-metadata',{...payload,baseRevision:value.revision,archived:!Boolean((value as Detail&{archived:number}).archived)});refresh();}catch(e){setError(describeError(e));}};
  const preview=mode==='Split'||mode==='Reader';
  const studio=mode==='Source'||mode==='Split';
  // This is a safe static preview of the draft; scripts intentionally disabled
  // until publication. Published interactive Reader uses existing server CSP.
  // All preview bytes are served by the scoped server endpoint after autosave.
  return <section className={'materials-v40-canvas'+(full?' is-full':'')}>
    <div className="materials-v40-row"><div><strong>{value.title}</strong><small> {value.name} · {revision?'Historical':'Published'} Rev {revision??fileRev}</small></div><div className="materials-v40-row">
      <button className="btn" onClick={()=>setFull(v=>!v)}>{full?'Exit full screen':'Maximize'}</button>
      <OpenStorageLocation fileId={value.fileId} name={value.name}/>
      <details className="material-tools"><summary className="btn">资源操作</summary><div>
      <button className="btn" onClick={()=>void copy()}>Copy link</button>
      <button className="btn" onClick={()=>void copy(true)}>Copy pinned link</button>
      <button className="btn" onClick={()=>void quickAccess()}>Quick Access +</button>

      {value.editable?<button className="btn" onClick={()=>void rename()}>Rename</button>:null}
      {!revision?<button className="btn" disabled={dirty||pending} onClick={()=>void setArchived()}>{(value as Detail&{archived:number}).archived?'Unarchive':'Archive resource'}</button>:null}
    </div></details></div></div>
    <div className="materials-v40-row materials-v40-modes">
      {(['Reader','Source','Split','AI View','History','Package'] as const).filter(m=>(m!=='Package'||(!revision&&!value.pinned))&&(!['Source','Split'].includes(m)||value.sourceStatus==='available')).map(m=><button key={m} className={'btn '+(mode===m?'btn-primary':'')} onClick={()=>{if(hasUnsavedDraft()){setError('Save the current draft before switching modes.');return;}setMode(m);}}>{m}</button>)}
      {revision?<button className="btn" onClick={()=>onRevision(undefined)}>Back to Latest</button>:null}
    </div>
    {error?<p role="alert" className="error-text">{error}</p>:null}
    {notice?<p role="status">{notice}</p>:null}
    {value.sourceStatus!=='available'?<p className="muted">Reader remains available. {value.sourceStatus==='too_large'?'HTML exceeds the 1 MB Source Studio limit.':'Source is not UTF-8.'} Use Open Storage Location to edit externally.</p>:null}
    {studio?<div className="materials-v40-row"><strong>Source Studio</strong><span className="muted">{value.editable?dirty?'Unsaved draft':pending?'Saving…':'Local draft · base Rev '+base:'Read only'}</span>
      {value.editable?<><button className="btn" disabled={!dirty||pending} onClick={()=>void saveDraft()}>Save draft</button><button className="btn btn-primary" disabled={pending||source===published} onClick={()=>void publish()}>Publish revision</button>{draftRev>0?<><button className="btn" disabled={pending} onClick={()=>void rebase(true)}>Reset draft</button><button className="btn" disabled={pending} onClick={()=>void rebase(false)}>Rebase reviewed draft</button></>:null}</>:null}
    </div>:null}
    <div className={'materials-v40-body'+(mode==='Split'?' is-split':'')}>
      {studio?<div className="materials-v40-editor">
        <div className="materials-v40-row"><input aria-label="Find source text" placeholder="Find…" value={find} onChange={e=>setFind(e.target.value)}/>
          <button className="btn" disabled={!find} onClick={()=>{const el=sourceRef.current;if(!el)return;let i=source.indexOf(find,el.selectionEnd);if(i<0)i=source.indexOf(find);if(i>=0){el.focus();el.setSelectionRange(i,i+find.length);}}}>Find next</button>
          {value.editable?<><input aria-label="Replacement text" placeholder="Replace with…" value={replacement} onChange={e=>setReplacement(e.target.value)}/><button className="btn" disabled={!find||pending} onClick={()=>{setSource(v=>v.split(find).join(replacement));setDirty(true);setError('');}}>Replace all</button></>:null}
        </div><small>{source.split('\n').length} lines · UTF-8</small>
        <textarea ref={sourceRef} className="materials-v40-source" aria-label="HTML source" spellCheck={false} readOnly={!value.editable||pending} value={source} onChange={e=>{setSource(e.target.value);refs.current.dirty=true;setDirty(true);setError('');setNotice('');}}/>
      </div>:null}
      {preview?(mode==='Reader'?<PreviewContent key={value.fileId+':'+(revision??fileRev)} target={{kind:'file',fileId:value.fileId,name:value.name,revision:revision??(value.pinned?value.viewRevision:null),size:value.size}} inlineControls resourceMode/>:<div><label><input type="checkbox" checked={interactive} onChange={e=>{if(!e.target.checked||window.confirm('Run trusted draft scripts in the isolated preview?'))setInteractive(e.target.checked);}}/> Interactive draft preview</label>{dirty?<p className="muted">Preview refreshes after draft autosave.</p>:null}<iframe key={interactive?'interactive':'static'} className="materials-v40-frame" title="Draft preview" sandbox={interactive?'allow-scripts':''} referrerPolicy="no-referrer" src={'/api/work-hub/resource-preview?'+new URLSearchParams({kind:'html',id:node.id,resource:value.id,interactive:interactive?'1':'0',...(revision?{revision:String(revision)}:{}),...(draftRev?{draftRevision:String(draftRev)}:{})})}/></div>):null}
      {mode==='Package'?<ResourcePackageStudio nodeId={node.id} rid={value.id} requestedRevision={packageRevision}/>:null}
      {mode==='AI View'?<div><button className="btn" onClick={async()=>{try{await post('materials-v40-index-refresh',{...payload,revision});setNotice('Local knowledge index refreshed.');refresh();}catch(e){setError(describeError(e));}}}>Refresh local index</button><p className="muted">Local static extraction · published revision {value.viewRevision}. {value.knowledge.status==='partial'?'Partial extraction due to source size or encoding. ':''}Scripts are not executed.</p><pre className="materials-v40-knowledge">{value.knowledge.text||'No static text found.'}</pre></div>:null}
      {mode==='History'?<div>{value.history.map(h=><div className="materials-v40-history-row" key={h.revision}><strong>Revision {h.revision}</strong><span>{h.source}</span><button className="btn" disabled={dirty||pending} onClick={()=>onRevision(h.revision)}>Open revision</button></div>)}{source!==published?<details><summary>Compare draft with published source</summary><div className="materials-v40-diff"><pre>{published}</pre><pre>{source}</pre></div></details>:null}</div>:null}
    </div>
  </section>;
}
