import { useState } from 'react';
import { get, post } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { invalidate, useQuery } from '../../lib/queryCache';
import { Icon } from '../icons';
import { ModalDialog } from '../ModalDialog';
import type { NodeDTO } from '../../lib/types';

export type FamilyFile={fileId:string;name:string;version:string;normalized:string;revision:number;missing:boolean;owners:string[];ownerTitles?:Record<string,string>};
export type Family={id:string;title:string;revision:number;matchKey:string;members:FamilyFile[]};
export type Candidate={matchKey:string;title:string;familyId:string|null;revision:number|null;files:FamilyFile[]};
export type FamilyState={l1Id:string|null;eligible?:boolean;families:Family[];candidates:Candidate[]};
export const familyKey=(node:string)=>'materials-family:'+node;
export function refreshFamilies(){invalidate('materials-family:');invalidate('materials-v3:');}
export function useFamilies(node:string){
  return useQuery<FamilyState>(familyKey(node),signal=>get('material-family-list',{id:node},{signal}));
}
export async function confirmUploadedFamily(node:string,fileId:string){
  const state=await get<FamilyState>('material-family-list',{id:node});
  const candidate=state.candidates.find(c=>c.files.some(f=>f.fileId===fileId));
  if(!candidate)return;
  const files=candidate.familyId?candidate.files.filter(f=>f.fileId===fileId):candidate.files;
  const accepted=candidate.familyId||window.confirm('Detected a document series: '+candidate.title+'\n'+files.map(f=>f.name).join('\n')+'\nKeep each original and group them?');
  if(accepted){
    await post('material-family-change',{id:node,operation:'confirm',matchKey:candidate.matchKey,baseRevision:candidate.revision,fileIds:files.map(f=>f.fileId),confirm:true});
  }else{
    await post('material-family-change',{id:node,operation:'exclude',fileIds:[fileId],confirm:true});
  }
  refreshFamilies();
}

export function DocumentFamilies({node,onClose}:{node:NodeDTO;onClose:()=>void}){
  const query=useFamilies(node.id);
  const [problem,setProblem]=useState('');
  const [busy,setBusy]=useState(false);
  const [selected,setSelected]=useState<Set<string>>(new Set());
  const toggle=(fid:string)=>setSelected(old=>{const next=new Set(old);if(next.has(fid))next.delete(fid);else next.add(fid);return next;});
  const trashFamily=async(f:Family)=>{
    setBusy(true);setProblem('');
    try{
      const payload={id:node.id,familyId:f.id,baseRevision:f.revision};
      const impact=await post<{impactToken:string;files:{id:string;name:string;revision:number;materials:number;links:number;owners:string[];ownerTitles:Record<string,string>;families:{family_id:string;title:string}[]}[]}>('material-family-change',{...payload,operation:'delete-impact'});
      const lines=impact.files.map(m=>m.name+' · R'+m.revision+'\n  '+m.owners.map(id=>m.ownerTitles[id]??id).join(', ')+' · '+m.materials+' Materials / '+m.links+' links'+(m.families.some(x=>x.family_id!==f.id)?' · Other families: '+m.families.filter(x=>x.family_id!==f.id).map(x=>x.title).join(', '):''));
      if(!window.confirm('Move all '+impact.files.length+' originals in this series to the trash and remove all links?\n'+lines.join('\n')+'\nOriginals are not permanently deleted.'))return;
      await post('material-family-change',{...payload,operation:'delete-family',confirm:true,impactToken:impact.impactToken,files:impact.files.map(m=>({id:m.id,revision:m.revision}))});
      refreshFamilies();invalidate('filehub:');invalidate('node:');invalidate('tree');
    }catch(error){setProblem(describeError(error));}finally{setBusy(false);}
  };
  const change=async(body:object)=>{
    setBusy(true);setProblem('');
    try{await post('material-family-change',{id:node.id,confirm:true,...body});refreshFamilies();invalidate('node:');invalidate('tree');}
    catch(error){setProblem(describeError(error));}
    finally{setBusy(false);}
  };
  return <ModalDialog label="Document Families · L1" onClose={onClose} portal>
    <div className="material-family-manager">
      <div className="material-family-member"><h2>Document Families · L1</h2><button className="btn btn-icon" type="button" aria-label="Close Document Families" onClick={onClose}><Icon name="close"/></button></div>
      <p className="muted">Organizing series does not change originals, File IDs, revision history or existing work item links.</p>
      {query.status==='error'?<p role="alert">{describeError(query.error)}</p>:null}
      {problem?<p role="alert">{problem}</p>:null}
      <h3>Series to confirm</h3>
      {query.data?.candidates.map(c=><section key={c.matchKey}>
        <strong>{c.title}</strong>
        {c.files.map(f=><div key={f.fileId} className="material-family-member"><label><input type="checkbox" checked={selected.has(f.fileId)} onChange={()=>toggle(f.fileId)}/> {f.name} · {f.version}</label>
          {c.familyId?<button type="button" className="btn" disabled={busy} onClick={()=>{const version=window.prompt('Unique business version number',f.version);if(version)void change({operation:'confirm',matchKey:c.matchKey,baseRevision:c.revision,fileIds:[f.fileId],labels:{[f.fileId]:version}});}}>Set version</button>:null}
          <button type="button" className="btn" disabled={busy} onClick={()=>void change({operation:'exclude',fileIds:[f.fileId]})}>Keep separate</button></div>)}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={()=>{const chosen=c.files.filter(f=>selected.has(f.fileId));void change({operation:'confirm',matchKey:c.matchKey,baseRevision:c.revision,fileIds:(chosen.length?chosen:c.files).map(f=>f.fileId)});}}>{c.familyId?'Add to series':'Confirm series'}</button>
      </section>)}
      {query.data?.candidates.length===0?<p className="muted">No series to confirm.</p>:null}
      <h3>Confirmed series</h3>
      {query.data?.families.map(f=><section key={f.id}>
        <div className="material-family-member"><strong>{f.title}</strong><button className="btn" type="button" disabled={busy} onClick={()=>{const title=window.prompt('Series name',f.title);if(title)void change({operation:'rename',familyId:f.id,baseRevision:f.revision,title});}}>Rename</button></div>
        <div className="material-family-member"><button className="btn" type="button" disabled={busy||!f.members.length} onClick={()=>setSelected(old=>new Set([...old,...f.members.map(m=>m.fileId)]))}>Select whole series</button><button className="btn" type="button" onClick={()=>setSelected(old=>new Set([...old].filter(id=>!f.members.some(m=>m.fileId===id))))}>Clear selection</button><button className="btn btn-danger" type="button" disabled={busy||!f.members.length} onClick={()=>void trashFamily(f)}>Move whole series to trash…</button></div>
        {f.members.length>1?<button className="btn" type="button" disabled={busy||!f.members.some(m=>selected.has(m.fileId))} onClick={()=>{const title=window.prompt('New series name');if(title&&window.confirm('Split the selected members? Existing Follow Latest links keep following the original series. Pinned file links are unchanged.'))void change({operation:'split',familyId:f.id,baseRevision:f.revision,fileIds:f.members.filter(m=>selected.has(m.fileId)).map(m=>m.fileId),title,linkPolicy:'preserve'});}}>Split selected members</button>:null}
        {(query.data?.families??[]).some(other=>other.id!==f.id)?<details><summary>Merge into another series…</summary>{(query.data?.families??[]).filter(other=>other.id!==f.id).map(other=><button type="button" key={other.id} className="btn" disabled={busy} onClick={()=>{if(window.confirm('Merge '+f.title+' into '+other.title+'? Follow Latest links of the original series will be redirected to the target series. Pinned file links are unchanged.'))void change({operation:'merge',familyId:f.id,baseRevision:f.revision,targetFamilyId:other.id,targetRevision:other.revision,linkPolicy:'redirect'});}}>{other.title}</button>)}</details>:null}
        {(query.data?.families??[]).some(other=>other.id!==f.id)&&f.members.some(m=>selected.has(m.fileId))?<details><summary>Move selected members to another series…</summary>{(query.data?.families??[]).filter(other=>other.id!==f.id).map(other=><button type="button" key={other.id} className="btn" disabled={busy} onClick={()=>{if(window.confirm('Move the selected versions to '+other.title+'? Follow Latest links keep the original series. Pinned links are unchanged.'))void change({operation:'move',familyId:f.id,baseRevision:f.revision,targetFamilyId:other.id,targetRevision:other.revision,fileIds:f.members.filter(m=>selected.has(m.fileId)).map(m=>m.fileId),linkPolicy:'preserve'});}}>{other.title}</button>)}</details>:null}
        {f.members.map((m,i)=><div className="material-family-member" key={m.fileId}>
          <input type="checkbox" checked={selected.has(m.fileId)} aria-label={'Select '+m.name} onChange={()=>toggle(m.fileId)}/>
          <div><strong>{m.name}</strong><small>{m.version} · R{m.revision}{i===0?' · Latest':''}{m.missing?' · Missing':''}</small></div>
          <button type="button" className="btn" disabled={busy} onClick={()=>{const version=window.prompt('Business version label',m.version);if(version)void change({operation:'label',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId],version});}}>Version label</button>
          {f.members.length>1?<details><summary>Copy links from other versions</summary>{f.members.filter(s=>s.fileId!==m.fileId).map(s=><div key={s.fileId}><strong>{s.name}</strong>{s.owners.filter(id=>!m.owners.includes(id)).map(id=><button type="button" className="btn" key={id} disabled={busy} onClick={()=>{if(window.confirm('Also link '+m.name+' to '+(s.ownerTitles?.[id]??id)+'? The older version keeps its link.'))void change({operation:'copy-links',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId],sourceFileId:s.fileId,ownerIds:[id],copyMetadata:window.confirm('Also copy the Purpose / Description of this link?'),copyTags:window.confirm('Merge global Tags from the older version? Existing Tags on the newer version are not overwritten.')});}}>{s.ownerTitles?.[id]??id}</button>)}</div>)}</details>:null}
          <button type="button" className="btn btn-icon" title="Remove from series (keep original)" aria-label={'Remove '+m.name+' from series'} disabled={busy} onClick={()=>{if(window.confirm('Remove from series? The original and all links are kept.'))void change({operation:'remove',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId]});}}><Icon name="close"/></button>
        </div>)}
      </section>)}
      {query.data?.families.length===0?<p className="muted">No confirmed series.</p>:null}
    </div>
  </ModalDialog>;
}
