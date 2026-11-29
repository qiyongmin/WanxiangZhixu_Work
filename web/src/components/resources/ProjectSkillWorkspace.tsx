import { useCallback, useEffect, useRef, useState } from 'react';
import { guardNavigation, notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import { Icon } from '../icons';
import { studioRequest } from './SkillStudioMetadata';
import { SkillDraftTree } from './SkillDraftTree';
import { FileTree, SmartFileEditor, type SkillFiles } from './SkillFileWorkspace';

type Tree={files:SkillFiles;directories:string[]};
type Version={id:string;sequence:number;label:string;created:string};
type Info=Tree&{id:string;name:string;description:string;activeHash:string;draft:(Tree&{revision:number})|null;versions:Version[];conflict:boolean};
const signature=(tree:Tree)=>JSON.stringify([Object.entries(tree.files).sort(([a],[b])=>a.localeCompare(b)),[...tree.directories].sort()]);
export function ProjectSkillWorkspace({skillId,back}:{skillId:string;back:()=>void}){
  const [info,setInfo]=useState<Info|null>(null);
  const [tree,setTree]=useState<Tree>({files:{},directories:[]});
  const [baseline,setBaseline]=useState('');
  const [error,setError]=useState('');
  const [busy,setBusy]=useState(false);
  const [applying,setApplying]=useState(false);
  const [label,setLabel]=useState('');
  const [notice,setNotice]=useState('');
  const [history,setHistory]=useState<(Version&Tree)|null>(null);
  const [historyFile,setHistoryFile]=useState('SKILL.md');
  const current=useRef({info,tree,baseline});
  current.current={info,tree,baseline};
  const saving=useRef<Promise<boolean>|null>(null);
  const changed=useCallback(()=>!!current.current.info&&signature(current.current.tree)!==current.current.baseline,[]);
  const load=(next:Info)=>{
    const selected=next.draft||next;
    const value={files:selected.files,directories:selected.directories};
    const stamp=signature(value);
    current.current={info:next,tree:value,baseline:stamp};
    setInfo(next);setTree(value);setBaseline(stamp);notifyDraftChange();
  };
  useEffect(()=>{
    let active=true;setInfo(null);setError('');setHistory(null);
    void studioRequest<Info>('view=project-skill-workspace&id='+encodeURIComponent(skillId))
      .then(data=>{if(active)load(data);}).catch(e=>{if(active)setError(String(e));});
    return ()=>{active=false;};
  },[skillId]);
  const save=useCallback(async()=>{
    if(saving.current)await saving.current;
    const {info,tree}=current.current;
    if(!info||!changed())return true;
    const sent=signature(tree);
    setBusy(true);setError('');
    const task=(async()=>{
      try{
        const next=await studioRequest<Info>('',{action:'project-skill-draft-save',skillId,
          baseRevision:info.draft?.revision||0,activeHash:info.activeHash,...tree});
        current.current={...current.current,info:next,baseline:sent};setInfo(next);setBaseline(sent);
        notifyDraftChange();return true;
      }catch(e){setError(String(e));return false;}
      finally{setBusy(false);}
    })();
    saving.current=task;const result=await task;saving.current=null;return result;
  },[skillId,changed]);
  useEffect(()=>registerEditor('project-skill-v3:'+skillId,{dirty:changed,save,discard:()=>{
    const now=current.current.info;if(now)load(now);
  }}),[skillId,changed,save]);
  useEffect(()=>{
    if(!changed()||busy||error)return;
    const timer=window.setTimeout(()=>void save(),1500);return()=>window.clearTimeout(timer);
  },[tree,baseline,busy,error,save,changed]);
  const apply=async()=>{
    if(!window.confirm('Apply the saved draft to the original Project Skill? Agents will read the new files. A recovery snapshot is retained.'))return;
    if(!await save())return;
    const now=current.current.info;
    if(!now?.draft||changed())return;
    setBusy(true);setApplying(true);setError('');setNotice('');
    try{
      const data=await studioRequest<Info>('',{action:'project-skill-apply',skillId,baseRevision:now.draft.revision,label,confirmation:'Apply this Project Skill draft'});
      load(data);setLabel('');setNotice('Applied to original local Skill. Previous tree retained.');
    }catch(e){setError(String(e));}finally{setBusy(false);setApplying(false);}
  };
  const openVersion=async(id:string)=>{
    try{
      const data=await studioRequest<Version&Tree>('view=project-skill-version&id='+encodeURIComponent(skillId)+'&versionId='+encodeURIComponent(id));
      setHistory(data);setHistoryFile('SKILL.md');setError('');
    }catch(e){setError(String(e));}
  };
  const exportVersion=async(id:string)=>{
    try{
      const response=await fetch('/api/resources/v1/export?format=standard&projectSkillId='+encodeURIComponent(skillId)+'&versionId='+encodeURIComponent(id));
      if(!response.ok)throw new Error('Export unavailable (HTTP '+response.status+')');
      const uri=URL.createObjectURL(await response.blob()),a=document.createElement('a');
      a.href=uri;a.download=response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1]||'skill.zip';a.click();window.setTimeout(()=>URL.revokeObjectURL(uri),1000);
    }catch(e){setError(String(e));}
  };
  const restore=async()=>{
    if(!history||!window.confirm('Replace the working draft with this version? The active Skill stays unchanged until Apply.'))return;
    if(!await save())return;
    const now=current.current.info;if(!now)return;
    setBusy(true);setApplying(true);
    try{load(await studioRequest<Info>('',{action:'project-skill-version-restore',skillId,versionId:history.id,
      baseRevision:now.draft?.revision||0,activeHash:now.activeHash}));setHistory(null);setNotice('Historical version restored as draft.');}
    catch(e){setError(String(e));}finally{setBusy(false);setApplying(false);}
  };
  return <section className="resources-panel resources-project-editor">
    <button className="resources-back" onClick={()=>{if(!guardNavigation('/app/resources/skills',window.location.href,back))back();}}><Icon name="arrow-left"/> Back to Skills</button>
    <div className="resources-kind-head"><div><p className="resources-eyebrow">PROJECT SKILL · LOCAL ONLY</p><h2>{info?.name||skillId}</h2><p className="muted">{info?.description}</p></div></div>
    <p className="resources-kind-caution">Autosave writes a private draft. Apply is required to change the original Agent Skill files.</p>
    {error&&<p className="error-bar" role="alert">{error}</p>}
    {notice&&<p className="resources-notice" role="status">{notice}</p>}
    {info&&<>
      {info.conflict&&<p className="error-bar">Original files changed outside Work. Apply is blocked; preserve or export your draft and resolve the conflict before retrying.</p>}
      <div className="resources-editor-head"><span className="muted">{busy?'Saving…':changed()?'Unsaved changes':info.draft?'Draft saved · Revision '+info.draft.revision:'Active · no draft'}</span><button className="btn" disabled={busy||!changed()} onClick={()=>void save()}>Save draft</button></div>
      <fieldset className="skill-edit-fieldset" disabled={applying}><SkillDraftTree tree={tree} skillId={'project:'+skillId} onChange={next=>{setTree(next);notifyDraftChange();}}/></fieldset>
      <div className="resources-actions"><label>Version label (optional)<input value={label} onChange={e=>setLabel(e.target.value)} placeholder="2.0.0"/></label>
        <button className="btn btn-primary" disabled={busy||info.conflict||(!changed()&&!info.draft)} onClick={()=>void apply()}><Icon name="check"/> Apply Changes</button>
      </div>
      <details className="resources-version-section"><summary>Version History ({info.versions.length})</summary>
        {!info.versions.length&&<p className="muted">Unversioned. Your first Apply records an observed baseline and the newly applied version.</p>}
        {info.versions.map(v=><div className="skill-studio-link-row" key={v.id}><div><strong>v{v.label}</strong><p className="muted">{new Date(v.created).toLocaleString()}</p></div><button className="btn" onClick={()=>void openVersion(v.id)}>View / compare</button><button className="btn" onClick={()=>void exportVersion(v.id)}>Export</button></div>)}
        {history&&<><h4>v{history.label}</h4>
          <div className="resources-actions"><button className="btn" disabled={busy} onClick={()=>void restore()}>Restore as draft</button><button className="btn" onClick={()=>setHistory(null)}>Close</button></div>
          <p className="muted">{Object.keys({...history.files,...tree.files}).filter(p=>JSON.stringify(history.files[p])!==JSON.stringify(tree.files[p])).length} file differences from workspace</p>
          <div className="skill-file-workspace"><FileTree paths={Object.keys(history.files)} directories={history.directories} active={historyFile} onSelect={setHistoryFile}/><SmartFileEditor key={historyFile} path={historyFile} files={history.files} value={history.files[historyFile]} readOnly/></div>
        </>}
      </details>
    </>}
  </section>;
}
