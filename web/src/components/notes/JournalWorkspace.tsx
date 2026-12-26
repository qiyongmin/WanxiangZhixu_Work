import { lazy, Suspense, useEffect, useRef, useState, type CSSProperties } from 'react';
import type { JSONContent } from '@tiptap/react';
import { ApiError, get, post } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { invalidate, setData, useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { hasUnsavedDraft, notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import { activateNoteLink, cleanNoteHtml } from '../../lib/noteHtml';
import { permanentlyDeleteNotebookItem } from '../../lib/notebookPurge';
import type { NodeDTO, TreeView } from '../../lib/types';
import { Icon, type IconName } from '../icons';
import { UnconfirmedControls } from '../agent/UnconfirmedMark';
import { NoteEditor, type Draft } from './NoteEditor';
import './journal-v36.css';

const RichEditor=lazy(()=>import('./StructuredPageEditor').then(m=>({default:m.StructuredPageEditor})));
const types=['journal','meeting','decision','milestone','other'];
type PathItem={id:string;title:string};
type BodyPage={id:string;owner_id:string;title:string;html:string;revision:number;updated_at:string;documentJson?:JSONContent;unconfirmedWriteIds?:string[];timelineDate?:string|null};
type RefPage={id:string;owner_id:string;title:string;section_id:string;section_title?:string;sourcePath?:PathItem[];archivedAt?:string|null};
type StatusChange={node_id:string;node_revision:number;old_status:string;new_status:string;occurred_at:string};
type Event={tags?:string[];statusChange?:StatusChange;id:string;owner_id:string;title:string;kind:string;event_date:string;event_time:string|null;timezone:string|null;revision:number;body:BodyPage;legacySummary?:string;archivedAt?:string|null;pageIds:string[];taskIds:string[];linkedPages:RefPage[];linkedTasks:{id:string;title:string;status:string}[];sourcePath:PathItem[]};
type Timeline={items:{tags?:string[];statusChange?:StatusChange;timezone?:string|null;eventId:string;title:string;date:string;eventTime:string|null;kind:string;sourcePath:PathItem[]}[];total:number;rootId:string};
type PickerItem={id:string;title:string;path:PathItem[]};
type Branch={id:string;title:string;children:Map<string,Branch>;items:PickerItem[]};

const today=()=>{const now=new Date();return new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);};
/** Journal is its own tab (V3.11): /n/<L1>/journal[?event=…]. Old /notes?view=timeline links are redirected by Notes. */
export const journalUrl=(node:string,query:Record<string,string|null|undefined>={})=>{
  const q=new URLSearchParams();for(const [k,v] of Object.entries(query))if(v)q.set(k,v);
  return nodePath(node,'journal')+(q.toString()?'?'+q.toString():'');
};
const eventUrl=(node:string,event?:string,extra:Record<string,string|null|undefined>={})=>journalUrl(node,{event,...extra});
const KIND_ICON:Record<string,IconName>={journal:'note',meeting:'week',decision:'check-circle',milestone:'star',other:'clock'};
const WEEKDAY=new Intl.DateTimeFormat(undefined,{weekday:'short',timeZone:'UTC'});
const weekday=(day:string)=>{const d=new Date(day.slice(0,10)+'T00:00:00Z');return Number.isNaN(d.getTime())?'':WEEKDAY.format(d);};
/** Monday (ISO week start) of a YYYY-MM-DD day, as YYYY-MM-DD. */
export function weekStart(day:string):string{
  const d=new Date(day.slice(0,10)+'T00:00:00Z');if(Number.isNaN(d.getTime()))return day.slice(0,10);
  d.setUTCDate(d.getUTCDate()-((d.getUTCDay()+6)%7));return d.toISOString().slice(0,10);
}
const SHORT=new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',timeZone:'UTC'});
const MONTH=new Intl.DateTimeFormat(undefined,{month:'long',year:'numeric',timeZone:'UTC'});
/** Group heading for a day: "December 2026", or "This week" / "Last week" / "Dec 14 – 20". */
export function groupLabel(day:string,group:'month'|'week',todayDay:string):string{
  if(group==='month')return MONTH.format(new Date(day.slice(0,7)+'-01T00:00:00Z'));
  const start=weekStart(day),now=weekStart(todayDay);
  const diff=Math.round((Date.parse(now+'T00:00:00Z')-Date.parse(start+'T00:00:00Z'))/604800000);
  if(diff===0)return 'This week';if(diff===1)return 'Last week';if(diff===-1)return 'Next week';
  const end=new Date(start+'T00:00:00Z');end.setUTCDate(end.getUTCDate()+6);
  return SHORT.format(new Date(start+'T00:00:00Z'))+' – '+SHORT.format(end)+(start.slice(0,4)!==todayDay.slice(0,4)?', '+start.slice(0,4):'');
}
const groupKey=(day:string,group:'month'|'week')=>group==='month'?day.slice(0,7):weekStart(day);
const GROUP_KEY='kbw:v1:journal-group';

/** Level choices as the item tree of one L1 (depth-first, indented), so the place is easy to pick. */
export function levelOptions(tree:TreeView|undefined,rootId:string|undefined,maxDepth=3):{id:string;label:string;depth:number}[]{
  if(!tree||!rootId)return [];
  const kids=new Map<string,TreeView['nodes']>();
  for(const n of tree.nodes){if(n.parentId){const list=kids.get(n.parentId)??[];list.push(n);kids.set(n.parentId,list);}}
  const out:{id:string;label:string;depth:number}[]=[];const seen=new Set<string>();
  const walk=(id:string,top:boolean,prefix:string,last:boolean)=>{
    const n=tree.nodes.find(x=>x.id===id);if(!n||seen.has(id)||n.depth>maxDepth)return;seen.add(id);
    out.push({id,depth:n.depth,label:(top?'':prefix+(last?'└─ ':'├─ '))+'L'+n.depth+' · '+n.title});
    const children=(kids.get(id)??[]).filter(c=>c.depth<=maxDepth);
    const next=top?'':prefix+(last?'\u00a0\u00a0\u00a0\u00a0':'│\u00a0\u00a0 ');
    children.forEach((c,i)=>walk(c.id,false,next,i===children.length-1));
  };
  walk(rootId,true,'',true);
  return out;
}
const safe=(html:string)=>{const result=cleanNoteHtml(html);return result.ok?result.html:'';};
const refresh=()=>{invalidate('notebook-v36-');invalidate('notebook-timeline:');invalidate('notebook-pages:');invalidate('notebook-sections:');invalidate('notebook-v35-search:');};

/** First non-empty line of a rich-text JSON document or HTML string (max 120 chars). */
export function firstLineOf(source:JSONContent|string|null):string{
  let text='';
  if(typeof source==='string'){
    // DOMParser builds an inert document: no scripts or image handlers run.
    const box=new DOMParser().parseFromString(source,'text/html').body;
    for(const block of Array.from(box.querySelectorAll('p,h1,h2,h3,li,blockquote')).concat(box)){
      const line=(block.textContent??'').trim().split('\n')[0]?.trim()??'';if(line){text=line;break;}
    }
  }else if(source){
    const visit=(node:JSONContent):string=>{
      if(node.type==='text')return node.text??'';
      return (node.content??[]).map(visit).join('');
    };
    for(const block of source.content??[]){const line=visit(block).trim();if(line){text=line;break;}}
  }
  return text.length>120?text.slice(0,119)+'…':text;
}

export async function startEventDraft(nodeId:string,reference?:string,under?:string|null){
  if(hasUnsavedDraft())throw new Error('Save or discard your current edits before creating an Event.');
  const {page}=await post<{page:BodyPage}>('notebook-v36-draft-create',{id:nodeId});
  setData('notebook-v36-draft:'+nodeId+':'+page.id,page);
  navigate(journalUrl(nodeId,{draft:page.id,reference,source:under}));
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

function EventComposer({node,initialEvent,page,reference,presetTag,tree,onSaved,onRestored,onClose}:{node:NodeDTO;initialEvent?:Event;page:BodyPage;reference?:string;presetTag?:string|null;tree:TreeView|undefined;onSaved:(event:Event,first:boolean,clean:boolean)=>void;onRestored:(event:Event)=>void;onClose:()=>void}){
  const [event,setEvent]=useState(initialEvent);
  const current=useRef(initialEvent);
  const bodyRevision=useRef(page.revision);
  const [title,setTitle]=useState(initialEvent?.title??'');
  const [kind,setKind]=useState(initialEvent?.kind??'journal');
  const [day,setDay]=useState(initialEvent?.event_date??today());
  // V3.8 level tag: which L1/L2/L3 this Event is about (defaults to where you started it).
  const [levelTag,setLevelTag]=useState(initialEvent?.owner_id??presetTag??page.owner_id);
  const [refs,setRefs]=useState<string[]>(initialEvent?.pageIds??(reference?[reference]:[]));
  const [tasks,setTasks]=useState<string[]>(initialEvent?.taskIds??[]);
  // Older HTML bodies open in the rich editor too; saving falls back to HTML if the server refuses the upgrade.
  const [structured,setStructured]=useState(true);
  const [legacyKept,setLegacyKept]=useState(false);
  const htmlDraft=useRef(page.html);
  const bridge=useRef(false);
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
  const state=useRef({title,kind,day,refs,tasks,structured,html,levelTag});
  state.current={title,kind,day,refs,tasks,structured,html,levelTag};
  const changed=()=>{editVersion.current++;setVersion(editVersion.current);dirtyRef.current=true;setDirty(true);setError('');setConflict(false);};
  const clear=()=>{dirtyRef.current=false;setDirty(false);notifyDraftChange();};
  const saveRef=useRef<()=>Promise<boolean>>(async()=>false);
  const save=async():Promise<boolean>=>{
    if(request.current)return request.current;
    if(!dirtyRef.current)return true;
    if(uploadRef.current){setError('Wait for attachment uploads to finish.');return false;}
    const value=state.current,old=current.current,stamp=editVersion.current;
    if(!value.day){setError('Event Date is required.');return false;}
    // Title is optional: fall back to the first line of the body, then to the date.
    const derivedTitle=value.title.trim()||firstLineOf(value.structured?json.current:value.html)||'Note · '+value.day;
    if(value.structured&&!json.current){setError('Rich editor is not ready.');return false;}
    const clean=value.structured?null:cleanNoteHtml(value.html);
    const htmlOf=()=>{const r=cleanNoteHtml(htmlDraft.current);if(!r.ok)throw new Error('Unsupported HTML; original content retained.');return r.html;};
    if(clean&&!clean.ok){setError('Unsupported HTML; original content retained.');return false;}
    const data={eventId:old?.id,pageId:page.id,baseRevision:old?.revision,bodyBaseRevision:bodyRevision.current,
      title:derivedTitle,kind:value.kind,eventDate:value.day,eventTime:old?.event_time??null,timezone:old?.timezone??null,
      referencePageIds:value.refs,relatedTaskIds:value.tasks,
      ...(value.levelTag&&value.levelTag!==(old?.owner_id??page.owner_id)?{ownerId:value.levelTag}:{}),
      ...(value.structured&&!bridge.current?{json:json.current}:value.structured?{html:htmlOf()}:{html:clean?.ok?clean.html:value.html})};
    const work=(async()=>{
      setSaving(true);setError('');
      try{
        let res:{event:Event};
        try{res=await post<{event:Event}>('notebook-v36-event-save',data,{timeoutMs:20000});}
        catch(err){
          const code=err instanceof ApiError?err.code:'';
          if(!('json' in data)||page.documentJson||!['notebook_v35_conversion_loss','notebook_v35_file_scope','notebook_v35_image_type'].includes(code))throw err;
          bridge.current=true;
          const {json:_drop,...rest}=data as typeof data&{json?:unknown};void _drop;
          res=await post<{event:Event}>('notebook-v36-event-save',{...rest,html:htmlOf()},{timeoutMs:20000});
        }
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
  return <section className="kbw-journal-composer" aria-label={event?'Event editor':'New Event form'} onClick={e=>{if(e.target instanceof Element&&e.target.closest('.summary-html')&&activateNoteLink(e.target)){e.preventDefault();e.stopPropagation();}}}>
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
        <label className="kbw-journal-title"><span className="visually-hidden">Title</span><textarea rows={1} aria-label="Event title" value={title} maxLength={200} onChange={e=>{setTitle(e.target.value.replace(/[\r\n]+/g,' '));changed();}} placeholder="Title (optional · first line is used)"/></label>
        {event?.statusChange?<div className="kbw-journal-status-flow"><span className="kbw-journal-task-tag">tasks</span><span>Automatic · Work Revision {event.statusChange.node_revision}</span><span data-status={event.statusChange.old_status}>{event.statusChange.old_status}</span> → <span data-status={event.statusChange.new_status}>{event.statusChange.new_status}</span></div>:null}
        <div className="kbw-journal-meta" aria-label="Event properties">
          <label>Event Date<input type="date" value={day} required onChange={e=>{setDay(e.target.value);changed();}}/></label>
          <label>Type<select aria-label="Type" value={kind} onChange={e=>{setKind(e.target.value);changed();}}>{types.map(t=><option key={t} value={t}>{t}</option>)}</select></label>
          <label>Level<select aria-label="Level tag" value={levelTag} onChange={e=>{setLevelTag(e.target.value);changed();}}>
            {levelOptions(tree,nodeChain(tree,page.owner_id)[0]?.id).map(o=><option key={o.id} value={o.id}>{o.label}</option>)}
          </select></label>
          <p className="muted kbw-journal-source" title="Event source">{(event?.sourcePath??nodeChain(tree,page.owner_id)).map(n=>n.title).join(' / ')}</p>
        </div>
      </fieldset>
      {event?.legacySummary?<details open={!page.html.trim()} className="kbw-journal-legacy"><summary>Original Event Summary · preserved from V3.4</summary><div className="summary-html" dangerouslySetInnerHTML={{__html:safe(event.legacySummary)}}/></details>:null}
      <div className="event-formatting">
      <div ref={setToolbar} className="notebook-shared-toolbar" aria-label="Event formatting controls"/>
      {legacyKept?<p className="kbw-v35-upgrade" role="status">This older entry uses formatting the rich editor cannot keep, so it stays in the classic editor.</p>:null}
      </div>
      <div className="kbw-journal-editor-body" aria-busy={saving}>
        {structured?<Suspense fallback={<p>Preparing rich editor…</p>}><RichEditor pageId={page.id} nodeId={page.owner_id}
          nodeKind={owner?.kind??node.kind} initialHtml={html} initialJson={page.documentJson} toolbarTarget={toolbar} eventMode
          targetBlockId={new URLSearchParams(window.location.search).get('block')}
          onReady={doc=>{json.current=doc;}} onChange={doc=>{json.current=doc;changed();}} onBusyChange={setUploading}
          onHtmlChange={value=>{htmlDraft.current=value;}}
          onLegacyLoss={()=>{if(!dirtyRef.current){setLegacyKept(true);setStructured(false);json.current=null;}}}/></Suspense>:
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
  // Vertical view by default: L1/L2 see every Event below them, each tagged with its level.
  const [scope,setScope]=useState<'current'|'workstreams'|'descendants'>(node.depth<=2?'descendants':'current');
  const [tag,setTag]=useState('');
  const [group,setGroupState]=useState<'month'|'week'>(()=>{try{return localStorage.getItem(GROUP_KEY)==='"week"'?'week':'month';}catch{return 'month';}});
  const setGroup=(value:'month'|'week')=>{setGroupState(value);try{localStorage.setItem(GROUP_KEY,JSON.stringify(value));}catch{/* blocked */}};
  const stream=useRef<HTMLOListElement>(null);
  const effectiveSource=scope==='current'?node.id:source;
  const scopeOptions: {value:typeof scope; label:string; title:string}[]=[];
  if(node.depth<=2)scopeOptions.push({value:'descendants',label:'All levels',title:'Every Event at this level and below, tagged with its level'});
  scopeOptions.push({value:'current',label:'L'+node.depth+' only',title:'Only Events owned by this level'});
  if(node.depth===1)scopeOptions.push({value:'workstreams',label:'L1 + L2',title:'This level and its direct Workstreams / Campaigns'});
  const [archived,setArchived]=useState(false),[offset,setOffset]=useState(0),[error,setError]=useState(''),[creating,setCreating]=useState(false);
  const [editorEpoch,setEditorEpoch]=useState(0);
  const [sideWidth,setSideWidth]=useState<number|null>(null);
  const layout=useRef<HTMLDivElement>(null);
  const clamp=(width:number)=>Math.round(Math.max(230,Math.min((layout.current?.clientWidth??900)*.48,width)));
  const eventId=params.get('event'),draftId=params.get('draft'),pageId=params.get('page'),noteId=params.get('note');
  // V3.8: ?source=<item> narrows the one L1 Journal to an item and everything below it.
  const under=params.get('source');
  const tree=useQuery<TreeView>('tree',s=>get('tree',{}, {signal:s}));
  const result=useQuery<Timeline>('notebook-v36-events:'+JSON.stringify([node.id,scope,kind,effectiveSource,from,to,q,tag,archived,offset,under]),
    s=>get('notebook-v36-events',{id:node.id,scope,kind,source:effectiveSource,from,to,q,tag,archived:archived?'1':undefined,offset,limit:40,under:under||undefined},{signal:s}));
  const detailKey='notebook-v36-event:'+node.id+':'+(eventId??pageId??noteId??'none');
  const detail=useQuery<Event>(detailKey,s=>get('notebook-v36-event',{id:node.id,event:eventId,page:pageId,note:noteId},{signal:s}),{enabled:Boolean(eventId||pageId||noteId)&&!draftId});
  const draft=useQuery<BodyPage>('notebook-v36-draft:'+node.id+':'+draftId,s=>get('notebook-v36-draft',{id:node.id,page:draftId},{signal:s}),{enabled:Boolean(draftId)});
  const event=detail.data?.id?detail.data:undefined;
  useEffect(()=>{
    if(!draftId&&!eventId&&event?.id)navigate(eventUrl(node.id,event.id,{block:params.get('block'),source:under}),{replace:true});
  },[draftId,eventId,event?.id,node.id]);
  const begin=async()=>{setError('');setCreating(true);try{await startEventDraft(node.id,undefined,under);}catch(err){setError(describeError(err));}finally{setCreating(false);}};
  const saved=(value:Event,_first:boolean,clean:boolean)=>{
    setData('notebook-v36-event:'+node.id+':'+value.id,value);
    if(draftId&&clean)navigate(eventUrl(node.id,value.id,{source:under}),{replace:true});
    refresh();
  };
  const body=draftId?draft.data:event?.body;
  const linkedView=params.get('view')==='linked';
  const linked=useQuery<{linkedPages:RefPage[]}>('notebook-sections:'+node.id,s=>get('notebook-sections',{id:node.id},{signal:s}),{enabled:linkedView});
  const scopeNodes=(tree.data?.nodes??[]).filter(n=>n.id===node.id||(scope==='workstreams'?n.parentId===node.id&&(n.kind==='workstream'||n.kind==='campaign'):scope==='descendants'&&nodeChain(tree.data,n.id).some(p=>p.id===node.id)));
  const emptyActive=result.data?.total===0&&!kind&&!source&&!from&&!to&&!q&&!tag&&!archived&&!eventId&&!draftId&&!pageId&&!noteId&&!linkedView&&!under;
  // An empty active stream may still have archived Events. Retain the
  // archive filter in that case instead of hiding the restore entry point.
  const archivedCount=useQuery<Timeline>('notebook-v36-empty-archive:'+node.id+':'+scope+':'+effectiveSource,
    s=>get('notebook-v36-events',{id:node.id,scope,source:effectiveSource,archived:'1',limit:1,offset:0},{signal:s}),{enabled:emptyActive});
  const underNode=under?tree.data?.nodes.find(n=>n.id===under):undefined;
  const underChip=under?<button type="button" className="btn quiet-chip kbw-journal-under" onClick={()=>{
    const next=new URLSearchParams(params);next.delete('source');next.delete('view');navigate(nodePath(node.id,'journal')+(next.toString()?'?'+next.toString():''));
  }}>{'Showing '+(underNode?'L'+underNode.depth+' · '+underNode.title:'one item')+' ×'}</button>:null;
  const scopeControl=scopeOptions.length>1?<div className="kbw-journal-scope" role="group" aria-label="Timeline scope">
    {scopeOptions.map(option=><button key={option.value} type="button" title={option.title} aria-pressed={scope===option.value} onClick={()=>{setScope(option.value);setSource('');setOffset(0);}}>{option.label}</button>)}
  </div>:null;
  const newEvent=<button className="btn btn-primary kbw-journal-new" type="button" disabled={creating} onClick={()=>void begin()}><Icon name="plus" size={16}/> New Event</button>;
  const empty=emptyActive&&archivedCount.status==='success'&&archivedCount.data?.total===0;
  const todayDay=today();
  // Same colour per workstream as the L1 board rows (tree order, 6 tones).
  const rootId=nodeChain(tree.data,node.id)[0]?.id??node.id;
  const tones=new Map((tree.data?.nodes??[]).filter(n=>n.parentId===rootId&&(n.kind==='workstream'||n.kind==='campaign')).map((n,i)=>[n.id,i%6] as const));
  const anchorId=result.data?.items.find(item=>item.date.slice(0,10)<=todayDay)?.eventId;
  const hasFuture=Boolean(result.data?.items.some(item=>item.date.slice(0,10)>todayDay));
  const goToday=()=>{
    const row=anchorId?stream.current?.querySelector<HTMLElement>('[data-event-id="'+CSS.escape(anchorId)+'"]'):null;
    (row??stream.current)?.scrollIntoView({block:'start',behavior:'smooth'});
  };
  if(empty)return <div className="kbw-journal-empty">
    <div className="kbw-journal-empty-toolbar">{newEvent}{scopeControl}</div>
    {error?<p role="alert" className="notebook-error">{error}</p>:null}
    <p className="muted">No Events in this scope.</p>
  </div>;
  return <div ref={layout} className={'kbw-journal-layout'+(body?' has-event':'')+(linkedView?' has-linked':'')+(eventId||draftId||pageId||noteId?' has-selection':'')} style={sideWidth?{'--kbw-journal-side':sideWidth+'px'} as CSSProperties:undefined}>
    <aside className="kbw-journal-sidebar" aria-label="Journal Timeline">
      {newEvent}
      <div className="kbw-journal-sidebar-head"><strong>Journal Timeline</strong><span className="muted">{result.data?.total??0} Events · newest first</span>
        <span className="kbw-journal-group" role="group" aria-label="Group by">
          <button type="button" aria-pressed={group==='month'} onClick={()=>setGroup('month')}>Month</button>
          <button type="button" aria-pressed={group==='week'} onClick={()=>setGroup('week')}>Week</button>
        </span>
        <button type="button" className="btn kbw-journal-today" onClick={goToday} title="Scroll to today"><Icon name="clock" size={14}/> Today</button></div>
      {underChip}
      {scopeControl}
      <input aria-label="Search Events" type="search" placeholder="Search Events…" value={q} onChange={e=>{setQ(e.target.value);setOffset(0);}}/>
      <details className="kbw-journal-filters"><summary>Filters</summary>
        <label>Type<select value={kind} onChange={e=>{setKind(e.target.value);setOffset(0);}}><option value="">All types</option>{types.map(t=><option key={t}>{t}</option>)}</select></label>
        {scope!=='current'?<label>Source<select value={source} onChange={e=>{setSource(e.target.value);setOffset(0);}}><option value="">All in scope</option>{levelOptions(tree.data,node.id,3).filter(o=>scopeNodes.some(n=>n.id===o.id)).map(o=><option value={o.id} key={o.id}>{o.label.replace(/^L\d+ · /,'')}</option>)}</select></label>:null}
        <label>Tag<select aria-label="Event tag" value={tag} onChange={e=>{setTag(e.target.value);setOffset(0);}}><option value="">All tags</option><option value="tasks">tasks · Status changes</option></select></label>
        <label>From<input type="date" value={from} onChange={e=>{setFrom(e.target.value);setOffset(0);}}/></label>
        <label>To<input type="date" value={to} onChange={e=>{setTo(e.target.value);setOffset(0);}}/></label>
        <label><input type="checkbox" checked={archived} onChange={e=>{setArchived(e.target.checked);setOffset(0);}}/> Archived Events</label>
      </details>
      {result.status==='error'?<p role="alert">Unable to load Timeline.</p>:null}
      <ol ref={stream} className="kbw-journal-stream" aria-label="Events in chronological order, newest first">
      {result.data?.items.map((item,i)=><li key={item.eventId} className={'kbw-journal-row'+(item.eventId===anchorId&&hasFuture?' is-today-anchor':'')} data-event-id={item.eventId} data-kind={item.tags?.includes('tasks')?'tasks':item.kind}
        data-ws-tone={item.sourcePath[1]&&tones.has(item.sourcePath[1].id)?tones.get(item.sourcePath[1].id):undefined}>
        {i===0||groupKey(result.data!.items[i-1]!.date,group)!==groupKey(item.date,group)?<p className="kbw-journal-month">{groupLabel(item.date,group,todayDay)}</p>:null}
        {item.eventId===anchorId&&hasFuture?<p className="kbw-journal-now" aria-label="Today">Today · {SHORT.format(new Date(todayDay+'T00:00:00Z'))}</p>:null}
        <button className={eventId===item.eventId?'is-active':''} aria-current={eventId===item.eventId?"true":undefined} type="button" onClick={()=>navigate(eventUrl(node.id,item.eventId,{source:under}))}>
          <span className="kbw-tl-date" aria-hidden="true"><b>{Number(item.date.slice(8,10))||''}</b><small>{weekday(item.date)}</small></span>
          <span className="kbw-tl-dot" aria-hidden="true"><Icon name={item.tags?.includes('tasks')?'tasks':KIND_ICON[item.kind]??'clock'} size={13}/></span>
          <span className="kbw-tl-card">
          <span className="kbw-journal-event-meta"><time dateTime={item.date}>{item.date}{item.eventTime?" · "+item.eventTime+(item.statusChange&&item.timezone==='UTC'?" UTC":""):""}</time><span className="kbw-journal-kind" data-kind={item.kind}>{item.kind}</span>{item.tags?.includes('tasks')?<span className="kbw-journal-task-tag">tasks</span>:null}</span><strong>{item.title}</strong>{item.statusChange?<span className="kbw-journal-status-flow"><span data-status={item.statusChange.old_status}>{item.statusChange.old_status}</span><span aria-hidden="true">→</span><span data-status={item.statusChange.new_status}>{item.statusChange.new_status}</span></span>:null}{scope!=='current'?<span className="kbw-journal-origin" aria-label={'Event source: '+item.sourcePath.map(p=>p.title).join(' / ')}><span className="kbw-journal-origin-level">L{item.sourcePath.length}</span>{(item.sourcePath.at(-1)?.id===node.id?[]:item.sourcePath.slice(node.depth===1?1:node.depth-1)).map((p,j)=><span className="kbw-journal-origin-part" key={p.id}>{j>0?<span aria-hidden="true">→</span>:null}<span className="kbw-journal-origin-tag">{p.title}</span></span>)}</span>:null}
          </span>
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
      {body?<button className="btn kbw-journal-back" type="button" onClick={()=>navigate(journalUrl(node.id,{source:under}))}>← Timeline</button>:null}
      {error?<p role="alert" className="notebook-error">{error}</p>:null}
      {linkedView&&!body?<div className="kbw-journal-composer"><h3>Linked Pages</h3>{linked.data?.linkedPages.map(p=><button type="button" className="btn" key={p.id} onClick={()=>navigate(nodePath(p.owner_id,'notes')+'?page='+encodeURIComponent(p.id))}>{p.title}</button>)}{linked.data?.linkedPages.length===0?<p className="muted">No linked Pages.</p>:null}</div>:body?<EventComposer key={body.id+':'+editorEpoch} node={node} initialEvent={draftId?undefined:event} page={body} reference={params.get('reference')??undefined} presetTag={under}
        tree={tree.data} onSaved={saved} onRestored={value=>{setData('notebook-v36-event:'+node.id+':'+value.id,value);setEditorEpoch(v=>v+1);refresh();}} onClose={()=>navigate(journalUrl(node.id,{source:under}))}/>:<div className="notebook-page-empty">
        {detail.status==='error'||draft.status==='error'?'Unable to load this Event or draft.':
          eventId||draftId||pageId||noteId?'Loading Event…':'Select an Event on the timeline.'}
      </div>}
    </main>
  </div>;
}
