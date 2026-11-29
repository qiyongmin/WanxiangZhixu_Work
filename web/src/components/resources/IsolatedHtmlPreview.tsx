import { useState } from 'react';
import { studioRequest } from './SkillStudioMetadata';
import type { SkillFiles } from './SkillFileWorkspace';

type Event={type:'click';x:number;y:number}|{type:'scroll';delta:number}|{type:'text';text:string}|{type:'key';key:string};
type Shot={png:string;width:number;height:number;isolated:boolean};
export function IsolatedHtmlPreview({entry,files,onClose}:{entry:string;files:SkillFiles;onClose:()=>void}){
  const [snapshot]=useState(files);
  const [events,setEvents]=useState<Event[]>([]);
  const [shot,setShot]=useState<Shot|null>(null);
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  const [text,setText]=useState('');
  const render=async(next:Event[])=>{
    if(busy)return;
    if(next.length>24){setError('Interaction limit reached. Reset the isolated preview.');return;}
    setBusy(true);setError('');
    try{
      const data=await studioRequest<Shot>('',{action:'skill-interactive-preview',entry,files:snapshot,
        events:next,width:1000,height:640,confirmation:'Run HTML in isolated preview'});
      if(!data.isolated)throw new Error('Isolation not verified');
      setEvents(next);setShot(data);
    }catch(e){setError(String(e));}finally{setBusy(false);}
  };
  return <section className="skill-interactive-preview">
    <div className="resources-editor-head"><strong>Isolated Interactive Preview</strong><button className="btn" onClick={onClose}>Close</button></div>
    <p className="muted">Runs a disposable Chromium renderer with no host files or network. Click the preview to interact. Each interaction replays the session; time-dependent content may differ.</p>
    {snapshot!==files&&<p className="muted">File edits are not included in this session. Close and reopen to preview the latest contents.</p>}
    {error&&<p role="alert" className="error-bar">{error}</p>}
    {!shot&&<button className="btn btn-primary" disabled={busy} onClick={()=>void render([])}>{busy?'Rendering…':'Run isolated preview'}</button>}
    {shot&&<>
      <img className="skill-interactive-image" alt="Interactive HTML rendering; click to interact" src={'data:image/png;base64,'+shot.png}
        role="button" tabIndex={0} aria-label="Interactive HTML preview"
        onClick={e=>{const r=e.currentTarget.getBoundingClientRect();const x=Math.max(0,Math.min(shot.width-1,Math.floor((e.clientX-r.left)*shot.width/r.width)));const y=Math.max(0,Math.min(shot.height-1,Math.floor((e.clientY-r.top)*shot.height/r.height)));void render([...events,{type:'click',x,y}]);}}
        onKeyDown={e=>{if(['Enter','Tab','Escape','Backspace','ArrowDown','ArrowUp','ArrowLeft','ArrowRight'].includes(e.key)){e.preventDefault();void render([...events,{type:'key',key:e.key}]);}}}/>
      <div className="resources-actions">
        <button className="btn" disabled={busy} onClick={()=>void render([...events,{type:'scroll',delta:-450}])}>Scroll up</button>
        <button className="btn" disabled={busy} onClick={()=>void render([...events,{type:'scroll',delta:450}])}>Scroll down</button>
        <button className="btn" disabled={busy} onClick={()=>void render([])}>Reset</button>
        <span className="muted">{busy?'Rendering…':events.length+'/24 interactions'}</span>
      </div>
      <form className="resources-add-file" onSubmit={e=>{e.preventDefault();if(text.trim()){void render([...events,{type:'text',text}]);setText('');}}}>
        <input aria-label="Type into focused HTML field" maxLength={512} value={text} onChange={e=>setText(e.target.value)} placeholder="Click a field, then type here"/>
        <button className="btn" disabled={busy||!text}>Type</button>
      </form>
    </>}
  </section>;
}
