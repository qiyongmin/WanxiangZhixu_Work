import { useEffect, useRef, useState } from 'react';
import { get, post } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useQuery, invalidate } from '../../lib/queryCache';
import { registerEditor, notifyDraftChange } from '../../lib/draftGuard';
import { navigate, nodePath } from '../../lib/router';

type Member={fileId:string;path:string;sourceRevision:number;sourceSha:string;encoding:'utf8'|'base64';content:string};
type Manifest={format:1;entry:string;files:Member[]};
type PackageView={latestRevision:number;revision:number;manifest:Manifest|null;history:{revision:number;sha:string;created_at:string}[];candidates:{fileId:string;path:string;revision:number;size:number;editable:boolean}[];editable:boolean;entryFileId:string;draft:{baseRevision:number;revision:number;manifest:Manifest}|null};
const MIME:Record<string,string>={html:'text/html',css:'text/css',js:'text/javascript',json:'application/json',md:'text/plain',txt:'text/plain',csv:'text/csv',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',svg:'image/svg+xml',woff:'font/woff',woff2:'font/woff2'};
const POLICY="default-src 'none'; script-src 'unsafe-inline' data:; style-src 'unsafe-inline' data:; img-src data:; font-src data:; media-src data:; connect-src data:; form-action 'none'; object-src 'none'; base-uri 'none'; frame-src 'none';";
const encode=(value:string)=>{const bytes=new TextEncoder().encode(value);let raw='';for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.slice(i,i+8192));return btoa(raw);};
const dataUri=(m:Member,content=m.content)=>'data:'+(MIME[m.path.split('.').pop()!.toLowerCase()]??'application/octet-stream')+';base64,'+(m.encoding==='utf8'?encode(content):content);

/** Derived renderer, never executes sources in the host document.
 * Only explicit captured members may resolve relative URLs. Unsupported
 * dynamic imports, remote endpoints, nested frames and navigation stay blocked
 * or unavailable. The original source is not rewritten on disk. */
export function packagePreview(manifest:Manifest,edits:Record<string,string>){
  const files=new Map(manifest.files.map(m=>[m.path,{...m,content:edits[m.path]??m.content}]));
  const resolve=(relative:string,from:string)=>{
    try{
      const base=new URL(from,'https://resource.invalid/');
      const url=new URL(relative,base);
      if(url.origin!=='https://resource.invalid'||url.search||url.hash)return undefined;
      const path=decodeURIComponent(url.pathname.slice(1));
      return files.get(path);
    }catch{return undefined;}
  };
  const css=(source:string,from:string)=>source.replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi,(_all,_q,url)=>{
    const m=resolve(url.trim(),from);return m&&m.encoding==='base64'?'url("'+dataUri(m)+'")':'url("data:,")';
  }).replace(/@import\s+[^;]+;/gi,'');
  const entry=files.get(manifest.entry);
  if(!entry)return '';
  const doc=new DOMParser().parseFromString(entry.content,'text/html');
  doc.querySelectorAll('base,iframe,frame,object,embed,meta[http-equiv]').forEach(n=>n.remove());
  for(const element of Array.from(doc.querySelectorAll('*'))){
    element.removeAttribute('srcset');element.removeAttribute('ping');element.removeAttribute('action');element.removeAttribute('formaction');
    for(const attr of ['src','href','poster','xlink:href']){
      const original=element.getAttribute(attr);if(original===null)continue;
      if(element.tagName==='A'){if(!original.startsWith('#'))element.removeAttribute(attr);continue;}
      if(original.startsWith('data:')&&element.tagName!=='SCRIPT')continue;
      const m=resolve(original,manifest.entry);
      if(!m){element.removeAttribute(attr);continue;}
      const ext=m.path.split('.').pop()?.toLowerCase();
      if(element.tagName==='LINK'&&ext==='css'){
        const style=doc.createElement('style');style.textContent=css(m.content,m.path);element.replaceWith(style);break;
      }
      if(element.tagName==='SCRIPT'&&ext!=='js'){element.removeAttribute(attr);continue;}
      element.setAttribute(attr,dataUri(m));
    }
    const inline=element.getAttribute('style');if(inline)element.setAttribute('style',css(inline,manifest.entry));
  }
  doc.querySelectorAll('style').forEach(el=>{el.textContent=css(el.textContent??'',manifest.entry);});
  const meta=doc.createElement('meta');meta.setAttribute('http-equiv','Content-Security-Policy');meta.setAttribute('content',POLICY);doc.head.prepend(meta);
  // Expose declared JSON/data members through data URLs, not a local HTTP server.
  const data=Object.fromEntries(Array.from(files.values()).filter(m=>m.path!==manifest.entry).map(m=>[m.path,dataUri(m)]));
  const loader=doc.createElement('script');
  loader.textContent='window.KBW_RESOURCE_ASSETS='+JSON.stringify(data).replace(/</g,'\\u003c')+';const kbwFetch=window.fetch.bind(window);window.fetch=(input,init)=>{if(typeof input==="string"){try{const u=new URL(input,"https://resource.invalid/"+'+JSON.stringify(manifest.entry).replace(/</g,'\\u003c')+');const p=decodeURIComponent(u.pathname.slice(1));if(u.origin==="https://resource.invalid"&&!u.search&&!u.hash&&Object.prototype.hasOwnProperty.call(window.KBW_RESOURCE_ASSETS,p))return kbwFetch(window.KBW_RESOURCE_ASSETS[p],init);}catch{}}return Promise.reject(new Error("Only declared package assets are available"));};';
  meta.after(loader);
  return '<!DOCTYPE html>'+doc.documentElement.outerHTML;
}
export function ResourcePackageStudio({nodeId,rid,requestedRevision}:{nodeId:string;rid:string;requestedRevision:string|null}){
  const historyRev=requestedRevision?Number(requestedRevision):undefined;
  const setHistoryRev=(rev:number|undefined)=>navigate(nodePath(nodeId,'materials')+'?view=workspace&resource='+encodeURIComponent(rid)+'&package=1'+(rev?'&packageRevision='+rev:''));
  const q=useQuery<PackageView>('materials-v40-package:'+nodeId+':'+rid+':'+(historyRev??'latest'),s=>get('materials-v40-package',{id:nodeId,resource:rid,packageRevision:historyRev},{signal:s,timeoutMs:15000}));
  if(q.status==='error')return <p role="alert">{describeError(q.error)}</p>;
  if(!q.data)return <p>Loading package…</p>;
  return <PackageEditor key={rid+':'+q.data.revision} value={q.data} nodeId={nodeId} rid={rid} historyRev={historyRev} onHistory={setHistoryRev}/>;
}
function PackageEditor({value,nodeId,rid,historyRev,onHistory}:{value:PackageView;nodeId:string;rid:string;historyRev?:number;onHistory:(n:number|undefined)=>void}){
  const [selected,setSelected]=useState<string[]>(value.manifest?.files.map(m=>m.fileId)??[value.entryFileId]);
  const [edits,setEdits]=useState<Record<string,string>>(()=>Object.fromEntries((value.draft?.manifest.files??value.manifest?.files??[]).filter(m=>m.encoding==='utf8').map(m=>[m.path,m.content])));
  const [file,setFile]=useState(value.manifest?.entry??'');
  const [draftRev,setDraftRev]=useState(value.draft?.revision??0);
  const [dirty,setDirty]=useState(false),[busy,setBusy]=useState(false),[interactive,setInteractive]=useState(false);
  const [error,setError]=useState(''),[notice,setNotice]=useState('');
  const state=useRef({dirty,busy,edits,draftRev});state.current={dirty,busy,edits,draftRev};
  const actionRef=useRef<()=>Promise<boolean>>(async()=>false);
  const payload={id:nodeId,resource:rid};
  const refresh=()=>invalidate('materials-v40-package:'+nodeId+':'+rid);
  const save=async()=>{
    if(state.current.busy)return false;
    if(!state.current.dirty)return true;
    const before=state.current;setBusy(true);setError('');
    try{const r=await post<{draftRevision:number}>('materials-v40-package-save',{...payload,baseRevision:value.latestRevision,draftRevision:before.draftRev,edits:before.edits},{timeoutMs:20000});
      setDraftRev(r.draftRevision);setDirty(false);state.current.dirty=false;state.current.draftRev=r.draftRevision;setNotice('Package draft saved locally.');return true;
    }catch(e){setError(describeError(e));return false;}finally{setBusy(false);notifyDraftChange();}
  };
  actionRef.current=save;
  useEffect(()=>registerEditor('materials-resource:package:'+rid,{dirty:()=>state.current.dirty||state.current.busy,save:()=>actionRef.current(),discard:()=>{if(state.current.busy)return false;setDirty(false);state.current.dirty=false;return true;}}),[rid]);
  useEffect(()=>{notifyDraftChange();if(!dirty||busy||error)return;const t=window.setTimeout(()=>void actionRef.current(),1200);return()=>window.clearTimeout(t);},[edits,dirty,busy,error]);
  const capture=async()=>{if(!window.confirm('Capture the selected original files as one immutable package release? Originals are unchanged.'))return;
    setBusy(true);setError('');try{await post('materials-v40-package-capture',{...payload,fileIds:selected,baseRevision:value.latestRevision},{timeoutMs:20000});refresh();}catch(e){setError(describeError(e));}finally{setBusy(false);}};
  const publish=async()=>{if(!window.confirm('Publish the complete package draft as a new release? Original source files remain unchanged.'))return;if(!await save())return;
    setBusy(true);try{await post('materials-v40-package-publish',{...payload,draftRevision:state.current.draftRev},{timeoutMs:20000});refresh();}catch(e){setError(describeError(e));}finally{setBusy(false);}};
  const discard=async()=>{if(!window.confirm('Discard only this saved package draft? Published releases remain.'))return;
    setBusy(true);try{await post('materials-v40-package-discard',{...payload,draftRevision:draftRev});setDraftRev(0);setDirty(false);setEdits(Object.fromEntries(value.manifest!.files.filter(m=>m.encoding==='utf8').map(m=>[m.path,m.content])));refresh();}catch(e){setError(describeError(e));}finally{setBusy(false);}};
  // Preview only a saved, server-owned snapshot. No client-side parsing of untrusted HTML.
  const canEdit=value.editable&&!historyRev;
  return <div className="materials-v40-package">
    <strong>HTML Package {value.revision?'· Release '+value.revision:''}</strong>
    <p className="muted">Explicitly linked files under the entry directory. Each release is a complete immutable snapshot; package edits never partially overwrite original files.</p>
    {error?<p role="alert">{error}</p>:null}{notice?<p role="status">{notice}</p>:null}
    {canEdit?<details open={!value.manifest}><summary>Register / reimport source files</summary>
      <p className="muted">Link assets through Library first. Select up to 40 files, 2 MB total.</p>
      {value.candidates.map(c=><label key={c.fileId} className="materials-v40-row"><input type="checkbox" checked={selected.includes(c.fileId)} disabled={busy||c.fileId===value.entryFileId} onChange={e=>setSelected(old=>e.target.checked?[...old,c.fileId]:old.filter(x=>x!==c.fileId))}/>{c.path} · Rev {c.revision}</label>)}
      <button className="btn" disabled={busy||dirty||Boolean(draftRev)} onClick={()=>void capture()}>{value.manifest?'Capture new release':'Register package'}</button>
    </details>:null}
    {value.history.length?<div className="materials-v40-row"><button className="btn" onClick={async()=>{try{await navigator.clipboard.writeText('/app'+nodePath(nodeId,'materials')+'?view=workspace&resource='+encodeURIComponent(rid)+'&package=1'+(historyRev?'&packageRevision='+historyRev:''));setNotice('Package link copied.');}catch(e){setError(describeError(e));}}}>Copy package link</button><button className="btn" onClick={async()=>{try{await navigator.clipboard.writeText('/app'+nodePath(nodeId,'materials')+'?view=workspace&resource='+encodeURIComponent(rid)+'&package=1&packageRevision='+value.revision);setNotice('Fixed package release link copied.');}catch(e){setError(describeError(e));}}}>Copy fixed release</button><label>Release <select value={historyRev??''} disabled={dirty||busy} onChange={e=>onHistory(e.target.value?Number(e.target.value):undefined)}><option value="">Latest</option>{value.history.map(h=><option key={h.revision} value={h.revision}>Release {h.revision}</option>)}</select></label></div>:null}
    {value.manifest?<><div className="materials-v40-row">
      {canEdit?<><button className="btn" disabled={!dirty||busy} onClick={()=>void save()}>Save package draft</button><button className="btn btn-primary" disabled={busy||(!dirty&&!draftRev)} onClick={()=>void publish()}>Publish package release</button>{draftRev?<button className="btn" disabled={busy} onClick={()=>void discard()}>Discard package draft</button>:null}</>:null}
      <label><input type="checkbox" checked={interactive} onChange={e=>{if(!e.target.checked||window.confirm('Run scripts from this resource in an opaque sandbox? Only enable trusted source. External fetch is blocked, but this is not a hardened malware sandbox.'))setInteractive(e.target.checked);}}/> Interactive preview (trusted)</label>
    </div><div className="materials-v40-body is-split">
      <div><select aria-label="Package source file" value={file} onChange={e=>setFile(e.target.value)}>{value.manifest.files.map(m=><option key={m.path} value={m.path}>{m.path}</option>)}</select>
      {value.manifest.files.find(m=>m.path===file)?.encoding==='utf8'?<textarea className="materials-v40-source" aria-label="Package source" readOnly={!canEdit||busy} value={edits[file]??''} onChange={e=>{setEdits(old=>({...old,[file]:e.target.value}));setDirty(true);setError('');}}/>:<p>Binary member · preserved in the snapshot</p>}</div>
      <iframe key={interactive?'interactive':'static'} className="materials-v40-frame" title="Package preview" sandbox={interactive?'allow-scripts':''} referrerPolicy="no-referrer"
        src={'/api/work-hub/resource-preview?'+new URLSearchParams({kind:'package',id:nodeId,resource:rid,interactive:interactive?'1':'0',...(historyRev?{packageRevision:String(historyRev)}:{}),...(draftRev?{draftRevision:String(draftRev)}:{})})}/>
    </div></>:null}
  </div>;
}
