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
  const accepted=candidate.familyId||window.confirm('识别到同一文档系列：'+candidate.title+'\n'+files.map(f=>f.name).join('\n')+'\n保留各自原件并归组？');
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
      if(!window.confirm('将整个系列的 '+impact.files.length+' 个原件移入回收站，并解除所有关联？\n'+lines.join('\n')+'\n此操作不永久删除原件。'))return;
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
      <p className="muted">系列组织不修改原件、File ID、历史 Revision 或现有工作项关联。</p>
      {query.status==='error'?<p role="alert">{describeError(query.error)}</p>:null}
      {problem?<p role="alert">{problem}</p>:null}
      <h3>待确认系列</h3>
      {query.data?.candidates.map(c=><section key={c.matchKey}>
        <strong>{c.title}</strong>
        {c.files.map(f=><div key={f.fileId} className="material-family-member"><label><input type="checkbox" checked={selected.has(f.fileId)} onChange={()=>toggle(f.fileId)}/> {f.name} · {f.version}</label>
          {c.familyId?<button type="button" className="btn" disabled={busy} onClick={()=>{const version=window.prompt('使用唯一业务版本号',f.version);if(version)void change({operation:'confirm',matchKey:c.matchKey,baseRevision:c.revision,fileIds:[f.fileId],labels:{[f.fileId]:version}});}}>指定版本</button>:null}
          <button type="button" className="btn" disabled={busy} onClick={()=>void change({operation:'exclude',fileIds:[f.fileId]})}>保持独立</button></div>)}
        <button type="button" className="btn btn-primary" disabled={busy} onClick={()=>{const chosen=c.files.filter(f=>selected.has(f.fileId));void change({operation:'confirm',matchKey:c.matchKey,baseRevision:c.revision,fileIds:(chosen.length?chosen:c.files).map(f=>f.fileId)});}}>{c.familyId?'加入系列':'确认系列'}</button>
      </section>)}
      {query.data?.candidates.length===0?<p className="muted">暂无待确认系列。</p>:null}
      <h3>已确认系列</h3>
      {query.data?.families.map(f=><section key={f.id}>
        <div className="material-family-member"><strong>{f.title}</strong><button className="btn" type="button" disabled={busy} onClick={()=>{const title=window.prompt('系列名称',f.title);if(title)void change({operation:'rename',familyId:f.id,baseRevision:f.revision,title});}}>Rename</button></div>
        <div className="material-family-member"><button className="btn" type="button" disabled={busy||!f.members.length} onClick={()=>setSelected(old=>new Set([...old,...f.members.map(m=>m.fileId)]))}>选择整个系列</button><button className="btn" type="button" onClick={()=>setSelected(old=>new Set([...old].filter(id=>!f.members.some(m=>m.fileId===id))))}>取消全选</button><button className="btn btn-danger" type="button" disabled={busy||!f.members.length} onClick={()=>void trashFamily(f)}>整个系列移入回收站…</button></div>
        {f.members.length>1?<button className="btn" type="button" disabled={busy||!f.members.some(m=>selected.has(m.fileId))} onClick={()=>{const title=window.prompt('新系列名称');if(title&&window.confirm('拆分选中成员？原有 Follow Latest 链接继续跟随原系列，固定文件链接不变。'))void change({operation:'split',familyId:f.id,baseRevision:f.revision,fileIds:f.members.filter(m=>selected.has(m.fileId)).map(m=>m.fileId),title,linkPolicy:'preserve'});}}>拆分选中成员</button>:null}
        {(query.data?.families??[]).some(other=>other.id!==f.id)?<details><summary>合并到其他系列…</summary>{(query.data?.families??[]).filter(other=>other.id!==f.id).map(other=><button type="button" key={other.id} className="btn" disabled={busy} onClick={()=>{if(window.confirm('将 '+f.title+' 合并至 '+other.title+'？原系列的 Follow Latest 链接将明确重定向到目标系列，固定文件链接保持不变。'))void change({operation:'merge',familyId:f.id,baseRevision:f.revision,targetFamilyId:other.id,targetRevision:other.revision,linkPolicy:'redirect'});}}>{other.title}</button>)}</details>:null}
        {(query.data?.families??[]).some(other=>other.id!==f.id)&&f.members.some(m=>selected.has(m.fileId))?<details><summary>移动选中成员到其他系列…</summary>{(query.data?.families??[]).filter(other=>other.id!==f.id).map(other=><button type="button" key={other.id} className="btn" disabled={busy} onClick={()=>{if(window.confirm('移动选中版本到 '+other.title+'？原系列的 Follow Latest 保留原系列身份，固定链接不变。'))void change({operation:'move',familyId:f.id,baseRevision:f.revision,targetFamilyId:other.id,targetRevision:other.revision,fileIds:f.members.filter(m=>selected.has(m.fileId)).map(m=>m.fileId),linkPolicy:'preserve'});}}>{other.title}</button>)}</details>:null}
        {f.members.map((m,i)=><div className="material-family-member" key={m.fileId}>
          <input type="checkbox" checked={selected.has(m.fileId)} aria-label={'Select '+m.name} onChange={()=>toggle(m.fileId)}/>
          <div><strong>{m.name}</strong><small>{m.version} · R{m.revision}{i===0?' · Latest':''}{m.missing?' · Missing':''}</small></div>
          <button type="button" className="btn" disabled={busy} onClick={()=>{const version=window.prompt('业务版本标签',m.version);if(version)void change({operation:'label',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId],version});}}>版本标签</button>
          {f.members.length>1?<details><summary>复制其他版本关联</summary>{f.members.filter(s=>s.fileId!==m.fileId).map(s=><div key={s.fileId}><strong>{s.name}</strong>{s.owners.filter(id=>!m.owners.includes(id)).map(id=><button type="button" className="btn" key={id} disabled={busy} onClick={()=>{if(window.confirm('将 '+m.name+' 同时关联至 '+(s.ownerTitles?.[id]??id)+'？旧版关联保留。'))void change({operation:'copy-links',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId],sourceFileId:s.fileId,ownerIds:[id],copyMetadata:window.confirm('同时复制该关联的 Purpose / Description？'),copyTags:window.confirm('合并旧版本的全局 Tags？不会覆盖新版本已有 Tags。')});}}>{s.ownerTitles?.[id]??id}</button>)}</div>)}</details>:null}
          <button type="button" className="btn btn-icon" title="移出系列（保留原件）" aria-label={'移出 '+m.name} disabled={busy} onClick={()=>{if(window.confirm('移出系列？原件与关联全部保留。'))void change({operation:'remove',familyId:f.id,baseRevision:f.revision,fileIds:[m.fileId]});}}><Icon name="close"/></button>
        </div>)}
      </section>)}
      {query.data?.families.length===0?<p className="muted">暂无已确认系列。</p>:null}
    </div>
  </ModalDialog>;
}
