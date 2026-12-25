import { useState } from 'react';
import { ApiError, getJson, postFileHub } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { fetchFiles } from '../../lib/phase4';
import { invalidate, useQuery } from '../../lib/queryCache';
import type { HubFile } from '../../lib/types';
import { ModalDialog } from '../ModalDialog';
import { Icon } from '../icons';
import { refreshFamilies } from './DocumentFamilies';
type Report={missing:{id:string;path:string;revision:number}[];pending:{path:string;reason:string;candidates:string[]}[];uploads:{operation_id:string;path:string;state:string}[];deletes:{operation_id:string;path:string;state:string}[];pins:{fileId:string;revision:number;path:string}[]};
export function MaterialIntegrity({onClose,mode}:{onClose:()=>void;mode:'integrity'|'trash'}){
 const query=useQuery<Report>('materials-integrity',signal=>getJson('/api/file-hub/integrity',{signal}),{enabled:mode==='integrity'});
 const trash=useQuery<HubFile[]>('materials-trash',signal=>fetchFiles(true,signal),{enabled:mode==='trash'});
 const [problem,setProblem]=useState(''),[busy,setBusy]=useState(false);
 const reload=()=>{for(const key of ['materials-integrity','materials-trash','materials-v3:','materials:','filehub:'])invalidate(key);refreshFamilies();};
 const act=async(body:object)=>{setBusy(true);setProblem('');try{await postFileHub({...body,confirm:true});reload();}catch(e){setProblem(describeError(e));}finally{setBusy(false);}};
 const restore=async(file:HubFile)=>{
  if(!window.confirm('Restore the original? Previous work item links are not restored automatically.'))return;
  setBusy(true);setProblem('');
  let name=file.name,independent=false;
  try{
   for(;;){
    try{await postFileHub({action:'restore-source',id:file.id,revision:file.revision,name,independent,confirm:true});reload();break;}
    catch(e){
     if(e instanceof ApiError&&e.code==='filename_exists'){const next=window.prompt('The original path is taken. Choose a new file name (keep the extension).',name);if(!next||next===name)break;name=next;continue;}
     if(e instanceof ApiError&&e.code==='business_version_conflict'&&!independent){if(!window.confirm('This business version number is already used by a newer file. Restore as a separate file and keep the old series audit?'))break;independent=true;continue;}
     throw e;
    }
   }
  }catch(e){setProblem(describeError(e));}finally{setBusy(false);}
 };
 return <ModalDialog label={mode==='trash'?'Recycle Bin':'File Integrity'} portal onClose={onClose}>
  <div className="material-family-manager">
   <div className="material-family-member"><h2>{mode==='trash'?'Recycle Bin':'File Integrity'}</h2><button className="btn btn-icon" title="Refresh" onClick={reload}>↻</button><button className="btn btn-icon" aria-label="Close" onClick={onClose}><Icon name="close"/></button></div>
   <p className="muted">Local File Hub global view · missing records are never deleted automatically.</p>
   {problem?<p role="alert">{problem}</p>:null}
   {mode==='trash'?<>
    {trash.status==='error'?<p role="alert">{describeError(trash.error)}</p>:null}
    {trash.data?.map(f=><section key={f.id}><strong>{f.name}</strong><small>{f.path} · R{f.revision}</small><button className="btn" disabled={busy} onClick={()=>void restore(f)}>Restore original</button></section>)}
    {trash.data?.length===0?<p>Trash is empty.</p>:null}
   </>:<>
    {query.status==='error'?<p role="alert">{describeError(query.error)}</p>:null}
    <h3>Missing Files ({query.data?.missing.length??0})</h3>
    {query.data?.missing.map(f=><section key={f.id}><strong>{f.path}</strong><small>{f.id} · R{f.revision} · Original links kept</small></section>)}
    <h3>Pending Identity ({query.data?.pending.length??0})</h3>
    {query.data?.pending.map(f=><section key={f.path}><strong>{f.path}</strong><small>{f.reason}</small>{f.reason!=='Source file missing'?f.candidates.map(id=><button className="btn" key={id} disabled={busy} onClick={()=>{if(window.confirm('Confirm this file on disk belongs to '+id+'? Its File ID history is kept.'))void act({action:'resolve-path',id,path:f.path});}}>Confirm identity · {id.slice(-8)}</button>):null}</section>)}
    <h3>Unfinished Operations</h3>
    {[...(query.data?.uploads??[]),...(query.data?.deletes??[])].map(op=><section key={op.operation_id}><strong>{op.path}</strong><small>{op.state} · {op.operation_id}</small></section>)}
    <h3>Protected Revision Links</h3>
    {query.data?.pins.map(p=><section key={p.fileId+':'+p.revision}><strong>{p.path} · R{p.revision}</strong><button className="btn" disabled={busy} onClick={()=>{if(window.confirm('Remove link protection for this revision? Copied links may stop working later. Pinned references from other Notes / Resources stay protected.'))void act({action:'unpin-revision-link',id:p.fileId,revision:p.revision});}}>Remove link protection</button></section>)}
   </>}
  </div>
 </ModalDialog>;
}
