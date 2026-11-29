import { useState } from 'react';
import { studioRequest } from './SkillStudioMetadata';

type Candidate={candidateId:string;commit:string;ref:string;repository:string;comparison:'three_way'|'two_way';changes:{path:string;status:string;change:string;localText:string|null;upstreamText:string|null}[]};
export function SkillUpstreamPanel({resourceId,source,blocked,onMerged}:{resourceId:string;source?:Record<string,unknown>;blocked:boolean;onMerged:()=>void}){
  const [candidate,setCandidate]=useState<Candidate|null>(null);
  const [checked,setChecked]=useState<string[]>([]);
  const [ref,setRef]=useState('');
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  if(!source||!(source.type==='github'||(source.type==='url'&&typeof source.uri==='string'&&source.uri.startsWith('https://github.com/'))))return null;
  const check=async()=>{
    setBusy(true);setError('');setCandidate(null);
    try{
      const data=await studioRequest<Candidate>('',{action:'skill-upstream-check',resourceId,ref});
      setCandidate(data);setChecked(data.changes.filter(c=>c.status==='upstream'||c.status==='merged').map(c=>c.path));
    }catch(e){setError(String(e));}finally{setBusy(false);}
  };
  const merge=async()=>{
    if(!candidate||!checked.length||!window.confirm('Save selected upstream changes into the private working draft? Active and installed Skills will not change.'))return;
    setBusy(true);setError('');
    try{await studioRequest('',{action:'skill-upstream-merge',resourceId,candidateId:candidate.candidateId,paths:checked});setCandidate(null);onMerged();}
    catch(e){setError(String(e));}finally{setBusy(false);}
  };
  return <section className="resources-panel skill-studio-upstream">
    <div className="resources-editor-head"><h3>Upstream Update</h3><button className="btn" disabled={blocked||busy} onClick={()=>void check()}>Check update</button></div>
    <label>Branch / ref (optional)<input value={ref} onChange={e=>setRef(e.target.value)} placeholder="Default branch or imported branch"/></label>
    <p className="muted">Manual check of the public GitHub source only. No local content is sent upstream.</p>
    {error&&<p role="alert" className="error-bar">{error}</p>}
    {candidate&&<>
      <p className="muted">{candidate.repository} · {candidate.ref} · {candidate.commit.slice(0,12)} · {candidate.comparison==='three_way'?'Three-way comparison':'Two-way comparison (no verified original baseline)'}</p>
      {!candidate.changes.length&&<p>No file differences.</p>}
      {candidate.changes.map(c=><details key={c.path} className="skill-upstream-diff"><summary>
        <label><input type="checkbox" disabled={c.status==='local'} checked={checked.includes(c.path)} onClick={e=>e.stopPropagation()} onChange={e=>setChecked(old=>e.target.checked?[...old,c.path]:old.filter(p=>p!==c.path))}/> {c.path} · {c.status} · {c.change}</label>
      </summary><div className="skill-editor-panes split"><div><strong>Local</strong><pre>{c.localText??'Binary / absent'}</pre></div><div><strong>Upstream</strong><pre>{c.upstreamText??'Binary / absent'}</pre></div></div>{c.status==='conflict'&&<small>Selecting this file chooses upstream; leave unchecked to keep local.</small>}</details>)}
      <button className="btn btn-primary" disabled={busy||blocked||!checked.length} onClick={()=>void merge()}>Import selected as draft ({checked.length})</button>
    </>}
  </section>;
}
