import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import type { JSONContent } from '@tiptap/react';
import { get, post } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { invalidate, setData, useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { hasUnsavedDraft, notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import { cleanNoteHtml } from '../../lib/noteHtml';
import { permanentlyDeleteNotebookItem } from '../../lib/notebookPurge';
import type { NodeDTO, TreeView } from '../../lib/types';
import { Icon } from '../icons';
import { UnconfirmedControls } from '../agent/UnconfirmedMark';
import { NoteEditor, type Draft } from './NoteEditor';
import './journal-v36.css';

const RichEditor=lazy(()=>import('./StructuredPageEditor').then(m=>({default:m.StructuredPageEditor})));
const types=['journal','meeting','decision','milestone','other'];
type PathItem={id:string;title:string};
type BodyPage={id:string;owner_id:string;title:string;html:string;revision:number;updated_at:string;documentJson?:JSONContent;unconfirmedWriteIds?:string[];timelineDate?:string|null};
type RefPage={id:string;owner_id:string;title:string;section_id:string;section_title?:string;sourcePath?:PathItem[];archivedAt?:string|null};
type Event={id:string;owner_id:string;title:string;kind:string;event_date:string;event_time:string|null;timezone:string|null;revision:number;body:BodyPage;legacySummary?:string;archivedAt?:string|null;pageIds:string[];taskIds:string[];linkedPages:RefPage[];linkedTasks:{id:string;title:string;status:string}[];sourcePath:PathItem[]};
type Timeline={items:{eventId:string;title:string;date:string;eventTime:string|null;kind:string;sourcePath:PathItem[]}[];total:number;rootId:string};
type PickerItem={id:string;title:string;path:PathItem[]};
type Branch={id:string;title:string;children:Map<string,Branch>;items:PickerItem[]};

const today=()=>{const now=new Date();return new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);};
const tz=()=>Intl.DateTimeFormat().resolvedOptions().timeZone||'UTC';
const eventUrl=(node:string,event?:string)=>nodePath(node,'notes')+'?view=timeline'+(event?'&event='+encodeURIComponent(event):'');
const safe=(html:string)=>{const result=cleanNoteHtml(html);return result.ok?result.html:'';};
const refresh=()=>{invalidate('notebook-v36-');invalidate('notebook-timeline:');invalidate('notebook-pages:');invalidate('notebook-sections:');invalidate('notebook-v35-search:');};

export async function startEventDraft(nodeId:string,reference?:string){
  if(hasUnsavedDraft())throw new Error('Save or discard your current edits before creating an Event.');
  const {page}=await post<{page:BodyPage}>('notebook-v36-draft-create',{id:nodeId});
  setData('notebook-v36-draft:'+nodeId+':'+page.id,page);
  navigate(eventUrl(nodeId)+'&draft='+encodeURIComponent(page.id)+(reference?'&reference='+encodeURIComponent(reference):''));
}

function treeBranches(items:PickerItem[]){
  const root:Branch={id:'',title:'',children:new Map(),items:[]};
  for(const item of items){
    let current=root;
    for(const part of item.path){
      if(!current.children.has(part.id))current.children.set(part.id,{...part,children:new Map(),items:[]});
      current=current.children.get(part.id)!;
    }
    current.items.push(item);
  }
  return root;
}
function TreePicker({items,selected,onChange,label}:{items:PickerItem[];selected:string[];onChange:(ids:string[])=>void;label:string}){
  const [search,setSearch]=useState('');
  const [opened,setOpened]=useState(false);
  const [pending,setPending]=useState<string[]>(selected);
  const filtered=items.filter(i=>[...i.path.map(p=>p.title),i.title].join(' / ').toLowerCase().includes(search.toLowerCase()));
  const root=treeBranches(filtered);
  const render=(branch:Branch,level=0)=><div className="kbw-journal-tree-branch">
    {Array.from(branch.children.values()).map(child=><details key={child.id} open={Boolean(search.trim())||level===0?true:undefined}>
      <summary>{child.title}</summary>{render(child,level+1)}
    </details>)}
    {branch.items.map(item=><label key={item.id} className="kbw-journal-tree-item">
      <input type="checkbox" checked={pending.includes(item.id)} onChange={e=>setPending(v=>e.target.checked?[...v,item.id]:v.filter(id=>id!==item.id))}/>
      <span>{item.title}</span></label>)}
  </div>;
  return <div className="kbw-journal-picker">
    <button className="btn" type="button" aria-expanded={opened} onClick={()=>{if(!opened){setPending(selected);setSearch('');}setOpened(v=>!v);}}>{label} ({selected.length})</button>
    {opened?<div className="kbw-journal-picker-panel">
      <input type="search" aria-label={'Search '+label} placeholder="Search titles and paths…" value={search} onChange={e=>setSearch(e.target.value)}/>
      {filtered.length?render(root):<p className="muted">No matching items.</p>}
      <div className="kbw-journal-actions"><button className="btn" type="button" onClick={()=>setOpened(false)}>Cancel selection</button>
      <button className="btn" type="button" onClick={()=>{if(pending.length!==selected.length||pending.some(id=>!selected.includes(id)))onChange(pending);setOpened(false);}}>Confirm selection ({pending.length})</button></div>
    </div>:null}
  </div>;
}
function nodeChain(tree:TreeView|undefined,id:string):PathItem[]{
  const map=new Map(tree?.nodes.map(n=>[n.id,n])??[]);const out:PathItem[]=[];const seen=new Set<string>();
  let n=map.get(id);
  while(n&&!seen.has(n.id)){seen.add(n.id);out.unshift({id:n.id,title:n.title});n=n.parentId?map.get(n.parentId):undefined;}
  return out;
}

function EventHistory({nodeId,eventId,onRestore}:{nodeId:string;eventId:string;onRestore?:(er:number,br:number)=>void}){
  const data=useQuery<{combined:{event_revision:number;body_revision:number;snapshot_json:string}[];events:{revision:number;snapshot_json:string;occurred_at:string}[];pages:{revision:number;title:string;html:string;occurred_at:string}[]}>('notebook-v36-history:'+eventId,s=>get('notebook-v36-event-history',{id:nodeId,event:eventId},{signal:s}));
  return <div className="kbw-journal-history">
    <strong>Unified revisions</strong>
    {data.data?.combined.map(r=>{const old=JSON.parse(r.snapshot_json) as Event;return <details key={r.event_revision+':'+r.body_revision}>
      <summary>Event {r.event_revision} · Body {r.body_revision} · {old.title}</summary>
      <p>{old.event_date} · {old.kind}</p>
      {old.legacySummary?<div className="summary-html" dangerouslySetInnerHTML={{__html:safe(old.legacySummary)}}/>:null}
      <div className="summary-html" dangerouslySetInnerHTML={{__html:safe(old.body.html)}}/>
      {onRestore?<button className="btn" type="button" onClick={()=>onRestore(r.event_revision,r.body_revision)}>Restore this revision</button>:null}
    </details>;})}
    <strong>Event revisions</strong>
    {data.data?.events.map(r=>{const old=JSON.parse(r.snapshot_json) as Event&{summary_html?:string};return <details key={r.revision}><summary>Revision {r.revision} · {r.occurred_at}</summary>
      <p>{old.title} · {old.event_date} · {old.kind}</p>
      {old.summary_html?<div className="summary-html" dangerouslySetInnerHTML={{__html:safe(old.summary_html)}}/>:null}
    </details>;})}
    <strong>Body revisions</strong>
    {data.data?.pages.map(r=><details key={r.revision}><summary>Revision {r.revision} · {r.title}</summary>
      <div className="summary-html" dangerouslySetInnerHTML={{__html:safe(r.html)}}/></details>)}
    {data.status==='error'?<p role="alert">Unable to load history.</p>:null}
  </div>;
}

function EventComposer({node,initialEvent,page,reference,tree,onSaved,onRestored,onClose}:{node:NodeDTO;initialEvent?:Event;page:BodyPage;reference?:string;tree:TreeView|undefined;onSaved:(event:Event,first:boolean,clean:boolean)=>void;onRestored:(event:Event)=>void;onClose:()=>void}){
  const [event,setEvent]=useState(initialEvent);
  const current=useRef(initialEvent);
  const bodyRevision=useRef(page.revision);
  const [title,setTitle]=useState(initialEvent?.title??'');
  const [kind,setKind]=useState(initialEvent?.kind??'journal');
  const [day,setDay]=useState(initialEvent?.event_date??today());
  const [time,setTime]=useState(initialEvent?.event_time??'');
  const [zone,setZone]=useState(initialEvent?.timezone??tz());
  const [refs,setRefs]=useState<string[]>(initialEvent?.pageIds??(reference?[reference]:[]));
  const [tasks,setTasks]=useState<string[]>(initialEvent?.taskIds??[]);
  const [structured,setStructured]=useState(Boolean(page.documentJson)||!page.html.trim());
  const [html,setHtml]=useState(page.html);
  const json=useRef<JSONContent|null>(page.documentJson??null);
  const [toolbar,setToolbar]=useState<HTMLDivElement|null>(null);
  const [version,setVersion]=useState(0);
  const editVersion=useRef(0);
  const dirtyRef=useRef(!initialEvent);
  const [dirty,setDirty]=useState(!initialEvent);
  const [saving,setSaving]=useState(false);
  const [uploading,setUploading]=useState(false);
  const uploadRef=useRef(false);uploadRef.current=uploading;
  const [error,setError]=useState('');
  const [conflict,setConflict]=useState(false);
  const [historyOpen,setHistoryOpen]=useState(false);
  const request=useRef<Promise<boolean>|null>(null);
  const state=useRef({title,kind,day,time,zone,refs,tasks,structured,html});
  state.current={title,kind,day,time,zone,refs,tasks,structured,html};
  const changed=()=>{editVersion.current++;setVersion(editVersion.current);dirtyRef.current=true;setDirty(true);setError('');setConflict(false);};
  const clear=()=>{dirtyRef.current=false;setDirty(false);notifyDraftChange();};
  const saveRef=useRef<()=>Promise<boolean>>(async()=>false);
  const save=async():Promise<boolean>=>{
    if(request.current)return request.current;
    if(!dirtyRef.current)return true;
    if(uploadRef.current){setError('Wait for attachment uploads to finish.');return false;}
    const value=state.current,old=current.current,stamp=editVersion.current;
    if(!value.title.trim()||!value.day){setError('Title and Event Date are required.');return false;}
    if(value.structured&&!json.current){setError('Rich editor is not ready.');return false;}
    const clean=value.structured?null:cleanNoteHtml(value.html);
    if(clean&&!clean.ok){setError('Unsupported HTML; original content retained.');return false;}
    const data={eventId:old?.id,pageId:page.id,baseRevision:old?.revision,bodyBaseRevision:bodyRevision.current,
      title:value.title.trim(),kind:value.kind,eventDate:value.day,eventTime:value.time||null,timezone:value.time?value.zone:null,
      referencePageIds:value.refs,relatedTaskIds:value.tasks,
      ...(value.structured?{json:json.current}:{html:clean?.ok?clean.html:value.html})};
    const work=(async()=>{
      setSaving(true);setError('');
      try{
        const res=await post<{event:Event}>('notebook-v36-event-save',data,{timeoutMs:20000});
        current.current=res.event;setEvent(res.event);bodyRevision.current=res.event.body.revision;
        const unchanged=stamp===editVersion.current;
        if(unchanged)clear();
        // Route only after the in-flight draft guard has been released.
        if(unchanged&&!old)window.setTimeout(()=>onSaved(res.event,true,true),0);
        else onSaved(res.event,!old,unchanged);
        return unchanged;
      }catch(err){setError('Not saved: '+describeError(err)+'. Your draft remains in this editor.');
        setConflict(err instanceof Error&&'status' in err&&(err as {status:number}).status===409);return false;}
      finally{setSaving(false);}
    })();
    request.current=work;
    try{return await work;}finally{request.current=null;notifyDraftChange();}
  };
  saveRef.current=save;
  useEffect(()=>registerEditor('notebook-event:'+page.id,{
    dirty:()=>dirtyRef.current||Boolean(request.current)||uploadRef.current,
    save:()=>saveRef.current(),
    discard:()=>{if(request.current||uploadRef.current){setError('Finish saving or uploading before leaving.');return false;}if(!current.current)void post('notebook-v36-draft-discard',{pageId:page.id}).catch(()=>{});clear();return true;}
  }),[page.id]);
  useEffect(()=>notifyDraftChange(),[dirty,saving,uploading]);
  useEffect(()=>{
    if(!event||!dirty||conflict||uploading)return;
    const timer=window.setTimeout(()=>void saveRef.current(),1500);
    return ()=>window.clearTimeout(timer);
  },[event,dirty,version,conflict,uploading]);
  const refTree=useQuery<{items:RefPage[]}>('notebook-v36-reference-tree:'+node.id,s=>get('notebook-v36-reference-tree',{id:node.id},{signal:s}));
  const refItems=(refTree.data?.items??[]).map(p=>({id:p.id,title:p.title,path:[...(p.sourcePath??[]),{id:p.section_id,title:p.section_title??'Notes'}]}));
  const root=nodeChain(tree,page.owner_id)[0]?.id;
  const taskItems=(tree?.nodes??[]).filter(n=>(n.kind==='task'||n.kind==='action')&&nodeChain(tree,n.id)[0]?.id===root).map(n=>({id:n.id,title:n.title,path:nodeChain(tree,n.id).slice(0,-1)}));
  const owner=tree?.nodes.find(n=>n.id===page.owner_id);
  const archived=Boolean(event?.archivedAt);
  const life=async(action:'archive'|'restore')=>{
    if(!current.current||saving)return;
    if(dirtyRef.current&&!await saveRef.current())return;
    if(!window.confirm(action==='archive'?'Archive this Event and its owned document? References remain.':'Restore this Event and its document?'))return;
    setSaving(true);
    try{const r=await post<{event:Event}>('notebook-v36-event-'+action,{eventId:current.current.id,baseRevision:current.current.revision,bodyBaseRevision:bodyRevision.current});
      current.current=r.event;bodyRevision.current=r.event.body.revision;setEvent(r.event);onSaved(r.event,false,true);}
    catch(err){setError(describeError(err));}finally{setSaving(false);}
  };
  const cancel=async()=>{
    if(saving||uploading)return;
    if(dirtyRef.current&&!window.confirm('Discard unsaved Event changes? Uploaded originals will remain available.'))return;
    try{if(!current.current)await post('notebook-v36-draft-discard',{pageId:page.id});clear();onClose();}
    catch(err){setError(describeError(err));}
  };
  const restoreRevision=async(er:number,br:number)=>{
    if(!current.current||saving||uploading||dirtyRef.current){setError('Save current Event edits before restoring a revision.');return;}
    if(!window.confirm('Restore this revision as a new Event revision? Current history is preserved.'))return;
    setSaving(true);
    try{
      const r=await post<{event:Event}>('notebook-v36-revision-restore',{eventId:current.current.id,baseRevision:current.current.revision,bodyBaseRevision:bodyRevision.current,eventRevision:er,bodyRevision:br});
      onRestored(r.event);
    }catch(err){setError('Restore failed: '+describeError(err));}
    finally{setSaving(false);}
  };
  const remove=async()=>{
    if(!event||dirtyRef.current||saving||uploading){setError('Save Event edits before deletion.');return;}
    try{if(await permanentlyDeleteNotebookItem('event',event.owner_id,event.id)){refresh();onClose();}}
    catch(err){setError(describeError(err));}
  };
  return <section className="kbw-journal-composer" aria-label={event?'Event editor':'New Event form'}>
    <div className="kbw-journal-compose-head"><strong>{event?'Event':'New Event'}</strong>
      <span role="status" className="notebook-save-status">{saving?'Saving…':dirty?'Unsaved changes':archived?'Archived':'Saved'}</span>
      {event?<button type="button" className="btn" onClick={()=>setHistoryOpen(v=>!v)}>History</button>:null}
    </div>
    {historyOpen&&event?<EventHistory nodeId={node.id} eventId={event.id} onRestore={archived?undefined:(er,br)=>void restoreRevision(er,br)}/>:null}
    {page.unconfirmedWriteIds?.length?<UnconfirmedControls writeId={page.unconfirmedWriteIds[0]!} subject={page.title} onDone={()=>refresh()}/>:null}
    {error?<p role="alert" className="notebook-error">{error}</p>:null}
    {archived?<div className="notebook-v34-archived-notice"><strong>{event?.title}</strong><p>Archived Event · {day}</p>
      <div className="summary-html" dangerouslySetInnerHTML={{__html:safe(page.html)}}/>
      <button className="btn" onClick={()=>void life('restore')}>Restore Event</button><button className="btn" onClick={()=>void remove()}>Delete Event Permanently…</button></div>:<>
      <fieldset className="kbw-journal-fields" disabled={saving}>
        <label className="kbw-journal-title">Title<input aria-label="Event title" value={title} maxLength={200} onChange={e=>{setTitle(e.target.value);changed();}} placeholder="Event title" required/></label>
        <details open={!event} className="event-properties"><summary>{day} · {kind}{time ? " · "+time : ""}</summary>
        <div className="kbw-journal-meta">
          <label>Event Date<input type="date" value={day} required onChange={e=>{setDay(e.target.value);changed();}}/></label>
          <label>Type<select value={kind} onChange={e=>{setKind(e.target.value);changed();}}>{types.map(t=><option key={t} value={t}>{t}</option>)}</select></label>
          <label>Time (optional)<input type="time" value={time} onChange={e=>{setTime(e.target.value);changed();}}/></label>
          {time?<label>Timezone<input value={zone} onChange={e=>{setZone(e.target.value);changed();}}/></label>:null}
        </div>
        <p className="muted kbw-journal-source">{(event?.sourcePath??nodeChain(tree,page.owner_id)).map(n=>n.title).join(' / ')}</p>
        </details>
      </fieldset>
      {event?.legacySummary?<details open={!page.html.trim()} className="kbw-journal-legacy"><summary>Original Event Summary · preserved from V3.4</summary><div className="summary-html" dangerouslySetInnerHTML={{__html:safe(event.legacySummary)}}/></details>:null}
      <details className="event-formatting"><summary>Formatting</summary>
      <div ref={setToolbar} className="notebook-shared-toolbar" aria-label="Event formatting controls"/>
      {!structured?<button className="kbw-v35-upgrade" type="button" onClick={()=>{setStructured(true);changed();}}>Use V3.5 Rich Editor · lossless conversion required</button>:null}
      {structured&&!page.documentJson&&page.html.trim()?<button className="btn" type="button" onClick={()=>{setStructured(false);json.current=null;changed();}}>Return to original HTML editor</button>:null}
      </details>
      <div className="kbw-journal-editor-body" aria-busy={saving}>
        {structured?<Suspense fallback={<p>Preparing rich editor…</p>}><RichEditor pageId={page.id} nodeId={page.owner_id}
          nodeKind={owner?.kind??node.kind} initialHtml={html} initialJson={page.documentJson} toolbarTarget={toolbar} eventMode
          targetBlockId={new URLSearchParams(window.location.search).get('block')}
          onReady={doc=>{json.current=doc;}} onChange={doc=>{json.current=doc;changed();}} onBusyChange={setUploading}/></Suspense>:
          <NoteEditor nodeId={page.owner_id} ordinal={1} draft={{id:page.id,title,html,expanded:true,sync:1} satisfies Draft} canvasMode toolbarTarget={toolbar}
            titleProblem={null} unconfirmedWriteId={null} legacy={false}
            onTitle={(_,t)=>{setTitle(t);changed();}} onHtml={(_,value)=>{setHtml(value);changed();}} onToggle={()=>{}} onDelete={()=>{}}/>}
      </div>
      <details className="kbw-journal-references"><summary>References ({refs.length}) · Related Tasks ({tasks.length})</summary><h4>References</h4>
        {refs.map(id=>{const p=refTree.data?.items.find(x=>x.id===id)??event?.linkedPages.find(x=>x.id===id);
          return <div className="kbw-journal-ref" key={id}><button type="button" className="btn" disabled={!p} onClick={()=>p&&navigate(nodePath(p.owner_id,'notes')+'?section='+encodeURIComponent(p.section_id)+'&page='+encodeURIComponent(p.id))}>{p?.title??'Unavailable legacy reference'}{p?.archivedAt?' · Archived':''}</button>
            <button type="button" className="btn btn-icon" aria-label={'Unlink '+(p?.title??'reference')} onClick={()=>{setRefs(a=>a.filter(x=>x!==id));changed();}}>×</button></div>;})}
        <TreePicker label="Link Pages" items={refItems} selected={refs} onChange={v=>{setRefs(v);changed();}}/>
        {refTree.status==='error'?<p role="alert">Unable to load Notes tree.</p>:null}
        <h4>Related Tasks</h4>
        {tasks.map(id=><div className="kbw-journal-ref" key={id}><span>{tree?.nodes.find(n=>n.id===id)?.title??event?.linkedTasks.find(t=>t.id===id)?.title??'Unavailable task'}</span><button className="btn btn-icon" aria-label="Unlink task" onClick={()=>{setTasks(a=>a.filter(x=>x!==id));changed();}}>×</button></div>)}
        <TreePicker label="Select Tasks" items={taskItems} selected={tasks} onChange={v=>{setTasks(v);changed();}}/>
      </details>
      <div className="kbw-journal-actions">
        {!event?<button type="button" className="btn" onClick={()=>void cancel()} disabled={saving||uploading}>Cancel</button>:null}
        {event?<button type="button" className="btn" disabled={saving||uploading} onClick={()=>void life('archive')}>Archive</button>:null}
        {event?<button type="button" className="btn kbw-notebook-delete-danger" onClick={()=>void remove()} disabled={saving||uploading}>Delete Event Permanently…</button>:null}
        <button className="btn btn-primary" type="button" disabled={saving||uploading||!dirty||!title.trim()||!day} onClick={()=>void save()}>Save Event</button>
      </div>
    </>}
  </section>;
}

export function JournalWorkspace({node,params}:{node:NodeDTO;params:URLSearchParams}){
  const [kind,setKind]=useState(''),[source,setSource]=useState(''),[from,setFrom]=useState(''),[to,setTo]=useState(''),[q,setQ]=useState('');
  const [archived,setArchived]=useState(false),[offset,setOffset]=useState(0),[error,setError]=useState(''),[creating,setCreating]=useState(false);
  const [editorEpoch,setEditorEpoch]=useState(0);
  const [sideWidth,setSideWidth]=useState<number|null>(null);
  const layout=useRef<HTMLDivElement>(null);
  const clamp=(width:number)=>Math.round(Math.max(230,Math.min((layout.current?.clientWidth??900)*.48,width)));
  const eventId=params.get('event'),draftId=params.get('draft'),pageId=params.get('page'),noteId=params.get('note');
  const tree=useQuery<TreeView>('tree',s=>get('tree',{}, {signal:s}));
  const result=useQuery<Timeline>('notebook-v36-events:'+JSON.stringify([node.id,kind,source,from,to,q,archived,offset]),
    s=>get('notebook-v36-events',{id:node.id,kind,source,from,to,q,archived:archived?'1':undefined,offset,limit:40},{signal:s}));
  const detailKey='notebook-v36-event:'+node.id+':'+(eventId??pageId??noteId??'none');
  const detail=useQuery<Event>(detailKey,s=>get('notebook-v36-event',{id:node.id,event:eventId,page:pageId,note:noteId},{signal:s}),{enabled:Boolean(eventId||pageId||noteId)&&!draftId});
  const draft=useQuery<BodyPage>('notebook-v36-draft:'+node.id+':'+draftId,s=>get('notebook-v36-draft',{id:node.id,page:draftId},{signal:s}),{enabled:Boolean(draftId)});
  const event=detail.data?.id?detail.data:undefined;
  useEffect(()=>{
    if(!draftId&&!eventId&&event?.id)navigate(eventUrl(node.id,event.id)+(params.get('block')?'&block='+encodeURIComponent(params.get('block')!):''),{replace:true});
  },[draftId,eventId,event?.id,node.id]);
  const begin=async()=>{setError('');setCreating(true);try{await startEventDraft(node.id);}catch(err){setError(describeError(err));}finally{setCreating(false);}};
  const saved=(value:Event,_first:boolean,clean:boolean)=>{
    setData('notebook-v36-event:'+node.id+':'+value.id,value);
    if(draftId&&clean)navigate(eventUrl(node.id,value.id),{replace:true});
    refresh();
  };
  const body=draftId?draft.data:event?.body;
  const linkedView=params.get('view')==='linked';
  const linked=useQuery<{linkedPages:RefPage[]}>('notebook-sections:'+node.id,s=>get('notebook-sections',{id:node.id},{signal:s}),{enabled:linkedView});
  const root=nodeChain(tree.data,node.id)[0]?.id;
  const emptyActive=result.data?.total===0&&!kind&&!source&&!from&&!to&&!q&&!archived&&!eventId&&!draftId&&!pageId&&!noteId&&!linkedView;
  // An empty active stream may still have archived Events. Retain the
  // archive filter in that case instead of hiding the restore entry point.
  const archivedCount=useQuery<Timeline>('notebook-v36-empty-archive:'+node.id,
    s=>get('notebook-v36-events',{id:node.id,archived:'1',limit:1,offset:0},{signal:s}),{enabled:emptyActive});
  const empty=emptyActive&&archivedCount.status==='success'&&archivedCount.data?.total===0;
  if(empty)return <div className="kbw-journal-empty">
    {error?<p role="alert" className="notebook-error">{error}</p>:null}
    <button className="btn btn-primary kbw-journal-new" type="button" disabled={creating} onClick={()=>void begin()}><Icon name="plus" size={16}/> New Event</button>
  </div>;
  return <div ref={layout} className={'kbw-journal-layout'+(body?' has-event':'')+(linkedView?' has-linked':'')+(eventId||draftId||pageId||noteId?' has-selection':'')} style={sideWidth?{'--kbw-journal-side':sideWidth+'px'} as CSSProperties:undefined}>
    <aside className="kbw-journal-sidebar" aria-label="Journal Timeline">
      <button className="btn btn-primary kbw-journal-new" type="button" disabled={creating} onClick={()=>void begin()}><Icon name="plus" size={16}/> New Event</button>
      <div className="kbw-journal-sidebar-head"><strong>Journal Timeline</strong><span className="muted">{result.data?.total??0} Events · newest first</span></div>
      <input aria-label="Search Events" type="search" placeholder="Search Events…" value={q} onChange={e=>{setQ(e.target.value);setOffset(0);}}/>
      <details className="kbw-journal-filters"><summary>Filters</summary>
        <label>Type<select value={kind} onChange={e=>{setKind(e.target.value);setOffset(0);}}><option value="">All types</option>{types.map(t=><option key={t}>{t}</option>)}</select></label>
        <label>Source<select value={source} onChange={e=>{setSource(e.target.value);setOffset(0);}}><option value="">Entire L1</option>{tree.data?.nodes.filter(n=>nodeChain(tree.data,n.id)[0]?.id===root).map(n=><option value={n.id} key={n.id}>{n.title}</option>)}</select></label>
        <label>From<input type="date" value={from} onChange={e=>{setFrom(e.target.value);setOffset(0);}}/></label>
        <label>To<input type="date" value={to} onChange={e=>{setTo(e.target.value);setOffset(0);}}/></label>
        <label><input type="checkbox" checked={archived} onChange={e=>{setArchived(e.target.checked);setOffset(0);}}/> Archived Events</label>
      </details>
      {result.status==='error'?<p role="alert">Unable to load Timeline.</p>:null}
      <ol className="kbw-journal-stream" aria-label="Events in chronological order, newest first">
      {result.data?.items.map((item,i)=><li key={item.eventId} className="kbw-journal-row" data-event-id={item.eventId}>
        {i===0||result.data!.items[i-1]?.date.slice(0,7)!==item.date.slice(0,7)?<p className="kbw-journal-month">{new Intl.DateTimeFormat(undefined,{month:"long",year:"numeric",timeZone:"UTC"}).format(new Date(item.date.slice(0,7)+"-01T00:00:00Z"))}</p>:null}
        <button className={eventId===item.eventId?'is-active':''} aria-current={eventId===item.eventId?"true":undefined} type="button" onClick={()=>navigate(eventUrl(node.id,item.eventId))}>
          <span className="kbw-journal-event-meta"><time dateTime={item.date}>{item.date}{item.eventTime?" · "+item.eventTime:""}</time><span className="kbw-journal-kind" data-kind={item.kind}>{item.kind}</span></span><strong>{item.title}</strong><small>{item.sourcePath.map(p=>p.title).join(' / ')}</small>
        </button>
      </li>)}
      </ol>
      {result.data?.total===0?<p className="muted">{emptyActive&&Boolean(archivedCount.data?.total)?"No active Events. Use Filters to view archived Events.":"No matching Events."}</p>:null}
      {(result.data?.total??0)>40?<div className="notebook-pagination"><button disabled={!offset} onClick={()=>setOffset(v=>Math.max(0,v-40))}>Previous</button><span>{offset+1}–{Math.min(offset+40,result.data!.total)}</span><button disabled={offset+40>=result.data!.total} onClick={()=>setOffset(v=>v+40)}>Next</button></div>:null}
    </aside>
    <div className="kbw-journal-splitter" role="separator" aria-label="Resize Timeline panel" aria-orientation="vertical" tabIndex={0}
      onPointerDown={e=>{e.currentTarget.setPointerCapture(e.pointerId);}}
      onPointerMove={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId)&&layout.current)setSideWidth(clamp(e.clientX-layout.current.getBoundingClientRect().left));}}
      onPointerUp={e=>{if(e.currentTarget.hasPointerCapture(e.pointerId))e.currentTarget.releasePointerCapture(e.pointerId);}}
      onKeyDown={e=>{if(e.key==='ArrowLeft'||e.key==='ArrowRight'){e.preventDefault();setSideWidth(clamp((sideWidth??(layout.current?.clientWidth??900)*.36)+(e.key==='ArrowLeft'?-20:20)));}}}/>
    <main className="kbw-journal-canvas" aria-label="Event detail">
      {body?<button className="btn kbw-journal-back" type="button" onClick={()=>navigate(eventUrl(node.id))}>← Timeline</button>:null}
      {error?<p role="alert" className="notebook-error">{error}</p>:null}
      {linkedView&&!body?<div className="kbw-journal-composer"><h3>Linked Pages</h3>{linked.data?.linkedPages.map(p=><button type="button" className="btn" key={p.id} onClick={()=>navigate(nodePath(p.owner_id,'notes')+'?page='+encodeURIComponent(p.id))}>{p.title}</button>)}{linked.data?.linkedPages.length===0?<p className="muted">No linked Pages.</p>:null}</div>:body?<EventComposer key={body.id+':'+editorEpoch} node={node} initialEvent={draftId?undefined:event} page={body} reference={params.get('reference')??undefined}
        tree={tree.data} onSaved={saved} onRestored={value=>{setData('notebook-v36-event:'+node.id+':'+value.id,value);setEditorEpoch(v=>v+1);refresh();}} onClose={()=>navigate(eventUrl(node.id))}/>:<div className="notebook-page-empty">
        {detail.status==='error'||draft.status==='error'?'Unable to load this Event or draft.':
          eventId||draftId||pageId||noteId?'Loading Event…':'Select an Event on the timeline.'}
      </div>}
    </main>
  </div>;
}
