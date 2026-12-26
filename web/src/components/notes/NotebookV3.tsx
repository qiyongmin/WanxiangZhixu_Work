import { lazy, Suspense, useCallback, useEffect, useRef, useState, type ReactNode, type SetStateAction } from 'react';
import { ApiError, get, post } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useQuery, invalidate, setData } from '../../lib/queryCache';
import { navigate, nodePath, useAppPath } from '../../lib/router';
import { notifyDraftChange, registerEditor, hasUnsavedDraft } from '../../lib/draftGuard';
import { firstLineOf, startEventDraft } from './JournalWorkspace';
import { NotebookEventEditor } from './NotebookEventEditor';
import { cleanNoteHtml } from '../../lib/noteHtml';
import { permanentlyDeleteNotebookItem, type NotebookDeleteKind } from '../../lib/notebookPurge';
import type { NodeDTO, TreeView } from '../../lib/types';
import { Icon } from '../icons';
import { NoteEditor, type Draft } from './NoteEditor';
import type { JSONContent } from '@tiptap/react';
const StructuredPageEditor=lazy(()=>import('./StructuredPageEditor').then(m=>({default:m.StructuredPageEditor})));
import { UnconfirmedControls } from '../agent/UnconfirmedMark';
import { Backlinks, NoteSearch, PageCards, RevisionDiff, ancestorsOf, buildTree, revisionForRestore,
  type TreePage } from './NotebookExtras';

interface Section { id:string;owner_id:string;title:string;role:string|null;position:number;pageCount:number;updated_at:string;
  /** V3.8: automatic Section of an L2 Workstream (virtual until its first Page). */
  autoFor?:string;virtual?:boolean; }
interface PageMeta {id:string;owner_id:string;section_id:string;title:string;position:number;revision:number;updated_at:string;legacy_id:string|null;timelineDate?:string|null;
  /** Project Notebook: set when the Page was written for a sub-level of the viewed node. */
  ownerTitle?:string;ownerDepth?:number;}
interface Page extends PageMeta {html:string;unconfirmedWriteIds:string[];links:string[];legacyHistory?:boolean;
  documentJson?:JSONContent;documentFormat?:'json';documentSourceRevision?:number;
  pageArchived?:boolean;sectionArchived?:boolean;sectionUpdatedAt?:string|null;}
export interface EventEntry {id:string;owner_id:string;title:string;kind:string;event_date:string;event_time:string|null;
  timezone:string|null;instant_utc:string|null;summary_html:string;revision:number;pageIds:string[];taskIds:string[];
  sourcePath:{id:string;title:string}[];
  linkedPages?:{id:string;title:string;owner_id:string;section_id:string;revision:number}[];
  archivedAt?:string|null;
  linkedTasks?:{id:string;title:string;status:string}[];}
interface SectionsResponse {sections:Section[];linkedPages:(PageMeta&{target_node_id:string})[];
  /** Project Notebook (V3.7): ordinary Sections are shared from the L1 root. */
  project?:{rootId:string;manageable:boolean};moveTargets?:{id:string;title:string}[];}
interface PagesResponse {items:PageMeta[];total:number;limit:number;offset:number;
  /** Project Notebook: per-owner counts in this Section, in tree order (drives the level filter). */
  sources?:{nodeId:string;title:string;level:number;count:number}[];}
interface TimelineEntry {
  key:string;type:'paired'|'page'|'event';pageId:string|null;eventId:string|null;
  pageOwnerId:string|null;eventOwnerId:string|null;pageSectionId?:string;
  pageRevision:number|null;eventRevision:number|null;date:string|null;eventTime:string|null;
  title:string;kind:string;sourcePath:{id:string;title:string;level?:number}[];
  linkedPageIds:string[];linkedTaskIds:string[];
}
interface TimelineResponse {items:TimelineEntry[];total:number;rootId:string;limit:number;offset:number;}
interface NotebookStatus {ready:boolean;version:number;}
interface PageResponse {page:Page;}

const dateToday=()=>{const now=new Date();return new Date(now.getTime()-now.getTimezoneOffset()*60000).toISOString().slice(0,10);};
const UNTITLED='Untitled Page';
const pageUrl=(node:string,section?:string|null,page?:string|null)=>
  nodePath(node,'notes')+(page?'?'+new URLSearchParams({...(section?{section}:{}),page}).toString():
    section?'?section='+encodeURIComponent(section):'');
function ask(label:string,initial=''):string|null {
  const text=window.prompt(label,initial);
  return text?.trim()||null;
}
/** Stable Section tint based on immutable Section ID, not its name or reorder position. */
export function sectionTone(id:string):number {
  let hash=0;
  for(const char of id)hash=(hash*33+char.charCodeAt(0))>>>0;
  return hash%6;
}
function safePreviewHtml(html:string):string {
  const result=cleanNoteHtml(html);
  return result.ok?result.html:'';
}
function readSet(key:string):Set<string>{
  try{const raw=JSON.parse(localStorage.getItem(key)||'[]');return new Set(Array.isArray(raw)?raw.filter((x):x is string=>typeof x==='string'):[]);}
  catch{return new Set();}
}
function useStoredSet(key:string):[Set<string>,(next:SetStateAction<Set<string>>)=>void]{
  const [value,setValue]=useState<Set<string>>(()=>readSet(key));
  const update=useCallback((next:SetStateAction<Set<string>>)=>setValue(current=>{
    const resolved=typeof next==='function'?next(current):next;
    try{localStorage.setItem(key,JSON.stringify([...resolved].slice(-400)));}catch{/* storage full or blocked */}
    return resolved;
  }),[key]);
  return [value,update];
}
function isSameProject(tree:TreeView|undefined,a:string,b:string){
  if(!tree)return false;
  const index=new Map(tree.nodes.map(node=>[node.id,node]));
  const root=(id:string)=>{let cursor=index.get(id);const seen=new Set<string>();
    while(cursor?.parentId&&!seen.has(cursor.id)){seen.add(cursor.id);cursor=index.get(cursor.parentId);}
    return cursor?.id;};
  const one=root(a),two=root(b);
  return Boolean(one&&two&&one===two);
}

function NotebookPageEditor({node,page,owner,onSaved,onDeleted,onRestored,toolbarTarget,historyRequest,v35Ready}:{node:NodeDTO;page:Page;
  onRestored?:()=>void;
  /** Level the Page was written for; file and rich-text APIs are scoped to it. */
  owner:{id:string;kind:string};
  onSaved:()=>void;onDeleted:()=>void;toolbarTarget:HTMLElement|null;historyRequest:{pageId:string;seq:number}|null;v35Ready:boolean}) {
  const [draft,setDraft]=useState<Draft>(()=>({id:page.id,title:page.title,html:page.html,expanded:true,sync:1}));
  // V3.10: every page opens in the rich editor. An older HTML page is upgraded on its first save;
  // if the server cannot upgrade it without loss, the edits are saved as HTML instead.
  const [legacyKept,setLegacyKept]=useState(false);
  const [structured,setStructured]=useState(()=>v35Ready);
  const jsonDraft=useRef<JSONContent|null>(page.documentJson??null);
  const htmlDraft=useRef<string>('');
  const bridge=useRef(false);
  const [dirty,setDirty]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,setError]=useState('');
  const [conflict,setConflict]=useState(false);
  const [historyOpen,setHistoryOpen]=useState(false);
  useEffect(()=>{if(historyRequest?.pageId===page.id)setHistoryOpen(true);},[historyRequest,page.id]);
  const [historyRevision,setHistoryRevision]=useState<number|null>(null);
  const [historyMode,setHistoryMode]=useState<'diff'|'preview'>('diff');
  const [restoring,setRestoring]=useState(false);
  const history=useQuery<{items:{revision:number;title:string;source:string;actor:string;occurred_at:string}[]}>('notebook-page-history:'+page.id,
    signal=>get('notebook-page-history',{page:page.id},{signal}),{enabled:historyOpen});
  const oldVersion=useQuery<{revision:number;title:string;html:string;occurred_at:string}>('notebook-page-revision:'+page.id+':'+historyRevision,
    signal=>get('notebook-page-revision',{page:page.id,revision:historyRevision},{signal}),
    {enabled:historyOpen&&historyRevision!==null});
  const revisionRef=useRef(page.revision);
  const draftRef=useRef(draft);draftRef.current=draft;
  const dirtyRef=useRef(dirty);dirtyRef.current=dirty;
  const version=useRef(0);
  const request=useRef<Promise<boolean>|null>(null);
  const saveRef=useRef<()=>Promise<boolean>>(async()=>true);
  useEffect(()=>registerEditor('notebook-page:'+page.id,{
    dirty:()=>dirtyRef.current||Boolean(request.current),
    save:()=>saveRef.current(),
    discard:()=>{dirtyRef.current=false;setDirty(false);}
  }),[page.id]);
  useEffect(()=>notifyDraftChange(),[dirty,saving]);
  useEffect(()=>{
    if(v35Ready && !dirtyRef.current && !legacyKept)setStructured(true);
  },[v35Ready,legacyKept]);
  useEffect(()=>{
    if(!dirtyRef.current && !request.current && page.revision!==revisionRef.current){
      revisionRef.current=page.revision;
      setDraft(d=>({...d,id:page.id,title:page.title,html:page.html,sync:d.sync+1}));
      if(page.documentJson)jsonDraft.current=page.documentJson;
      setError('');setConflict(false);
    }
  },[page]);
  const change=(kind:'title'|'html',value:string)=>{
    version.current++;
    dirtyRef.current=true;setDirty(true);setError('');setConflict(false);
    setDraft(before=>({...before,[kind]:value}));
  };
  const changeJson=(value:JSONContent)=>{
    jsonDraft.current=value;version.current++;
    dirtyRef.current=true;setDirty(true);setError('');setConflict(false);
  };
  const persist=useCallback(async():Promise<boolean>=>{
    if(request.current)return request.current;
    if(!dirtyRef.current)return true;
    const work=(async()=>{
      const changedAt=version.current;
      const copy=draftRef.current;
      if(!copy.title.trim()){setError('Page title cannot be empty.');return false;}
      // New Pages start as "Untitled Page"; name them after their first line once there is text.
      const autoTitle=copy.title.trim()===UNTITLED?firstLineOf(structured?jsonDraft.current:copy.html):'';
      const title=autoTitle||copy.title.trim();
      if(autoTitle){draftRef.current={...copy,title};setDraft(before=>({...before,title}));}
      const clean=structured?null:cleanNoteHtml(copy.html);
      if(!structured&&!clean?.ok){setError('Page content is not valid safe HTML.');return false;}
      if(structured&&!jsonDraft.current){setError('Structured editor is not ready.');return false;}
      setSaving(true);setError('');
      const asHtml=async()=>{
        const html=structured?cleanNoteHtml(htmlDraft.current):clean;
        if(!html?.ok)throw new Error('Page content is not valid safe HTML.');
        return post<PageResponse>('notebook-page-save',{pageId:page.id,baseRevision:revisionRef.current,title,html:html.html},{timeoutMs:20000});
      };
      try {
        let res:PageResponse;
        if(structured&&!bridge.current){
          try{
            res=await post<PageResponse>('notebook-v35-document-save',{pageId:page.id,baseRevision:revisionRef.current,
              title,json:jsonDraft.current},{timeoutMs:20000});
          }catch(err){
            const code=err instanceof ApiError?err.code:'';
            if(page.documentJson||!['notebook_v35_conversion_loss','notebook_v35_file_scope','notebook_v35_image_type'].includes(code))throw err;
            bridge.current=true;
            res=await asHtml();
          }
        }else res=await asHtml();
        revisionRef.current=res.page.revision;
        setData<Page>('notebook-page:'+node.id+':'+page.id,res.page);
        invalidate('notebook-pages:'+node.id);
        if(changedAt===version.current){dirtyRef.current=false;setDirty(false);}
        else window.setTimeout(()=>{void saveRef.current();},450);
        onSaved();
        return changedAt===version.current;
      }catch(err){
        const reason=describeError(err);
        setConflict(err instanceof Error && ('status' in err) && (err as {status:number}).status===409);
        setError('Not saved: '+reason+'. Your draft remains in this editor.');
        return false;
      }finally{setSaving(false);}
    })();
    request.current=work;
    try{return await work;}finally{request.current=null;notifyDraftChange();}
  },[node.id,page.id,onSaved,structured]);
  saveRef.current=persist;
  useEffect(()=>{
    if(!dirty||conflict)return;
    const timer=window.setTimeout(()=>{void persist();},1500);
    return ()=>window.clearTimeout(timer);
  },[draft,dirty,conflict,persist]);
  /** Restore = save the old content as a new Revision (history stays complete). */
  const restore=async(revision:number)=>{
    if(!window.confirm('Restore revision '+revision+'? The current text stays in the history as its own revision.'))return;
    if(dirtyRef.current&&!await persist())return;
    setRestoring(true);setError('');
    try{
      const old=await revisionForRestore(owner.id,page.id,revision);
      const title=old.title||draftRef.current.title||page.title;
      const res=await post<PageResponse>(old.format==='json'&&old.json?'notebook-v35-document-save':'notebook-page-save',{
        pageId:page.id,baseRevision:revisionRef.current,title,
        ...(old.format==='json'&&old.json?{json:old.json}:{html:old.html})},{timeoutMs:20000});
      revisionRef.current=res.page.revision;
      setData<Page>('notebook-page:'+node.id+':'+page.id,res.page);
      invalidate('notebook-pages:');invalidate('notebook-page-history:'+page.id);
      setHistoryRevision(null);
      onRestored?.();
    }catch(err){setError('Restore failed: '+describeError(err));}
    finally{setRestoring(false);}
  };
  const remove=async()=>{
    if(!window.confirm('Archive this Page? It can be restored later.'))return;
    if(dirtyRef.current&&!await persist())return;
    try{
      await post('notebook-page-archive',{pageId:page.id,baseRevision:revisionRef.current});
      invalidate('notebook-pages:'+node.id);invalidate('notebook-sections:'+node.id);
      onDeleted();
    }catch(err){setError('Could not archive Page: '+describeError(err));}
  };
  return <div className="notebook-editor notebook-canvas-editor" data-page-id={page.id} data-dirty={dirty?'true':'false'}>
    <div className="notebook-canvas-status" role="status" aria-live="polite">
      <span className={error?'notebook-error':'notebook-save-status'} title={'Revision '+revisionRef.current}>
        {error || (saving?'Saving…':dirty?'Unsaved changes':'Saved')}</span>
      {page.ownerTitle?<span className="notebook-page-owner" title="Written for this level">{page.ownerTitle}</span>:null}
      {page.unconfirmedWriteIds?.length ? <UnconfirmedControls writeId={page.unconfirmedWriteIds[0]!}
        subject={page.title} onDone={()=>{invalidate('notebook-page:'+node.id+':'+page.id);onSaved();}}/> : null}
    </div>
    {conflict?<div className="notebook-conflict" role="alert">This Page changed in another window. Copy your unsaved content before reloading. Never overwrite another Revision without reviewing it.
      <button type="button" className="btn" onClick={()=>{if(window.confirm('Discard your local edits and load the latest server version?')){dirtyRef.current=false;setDirty(false);setConflict(false);revisionRef.current=0;invalidate('notebook-page:'+node.id+':'+page.id);}}}>Reload latest</button>
    </div>:null}
    {historyOpen?<section className="notebook-page-history" aria-label="Page Revision History">
      <header className="nq-history-head"><h3>Version history {page.legacy_id?'· Older Node revisions remain in Activity':''}</h3>
        <button type="button" className="btn btn-icon" aria-label="Close version history" onClick={()=>{setHistoryOpen(false);setHistoryRevision(null);}}>
          <Icon name="close" size={15}/></button></header>
      <div className="notebook-history-list">
        {(history.data?.items??[]).map(rev=><button type="button" key={rev.revision}
          aria-pressed={historyRevision===rev.revision} onClick={()=>setHistoryRevision(rev.revision)}>
          Rev {rev.revision} · {rev.occurred_at.slice(0,16).replace('T',' ')} · {rev.source}</button>)}
      </div>
      {historyRevision!==null?<div className="notebook-history-preview">
        <div className="nq-history-tools">
          <strong>Revision {historyRevision}</strong>
          <span className="seg-mini" role="group" aria-label="Show">
            <button type="button" aria-pressed={historyMode==='diff'} onClick={()=>setHistoryMode('diff')}>Changes</button>
            <button type="button" aria-pressed={historyMode==='preview'} onClick={()=>setHistoryMode('preview')}>Preview</button>
          </span>
          {historyRevision!==revisionRef.current?<button type="button" className="btn" disabled={restoring} onClick={()=>void restore(historyRevision)}>
            {restoring?'Restoring…':'Restore this version'}</button>:<span className="muted">Current version</span>}
        </div>
        {historyMode==='diff'?<RevisionDiff ownerId={owner.id} pageId={page.id} revision={historyRevision} latest={revisionRef.current}/>:<>
          <p>{oldVersion.data?.title??'Loading revision…'}</p>
          {oldVersion.data?<div className="summary-html" dangerouslySetInnerHTML={{__html:safePreviewHtml(oldVersion.data.html)}}/>:null}
        </>}
      </div>:null}
    </section>:null}
    {legacyKept?<p className="kbw-v35-upgrade" role="status">This older page uses formatting the rich editor cannot keep, so it stays in the classic editor.</p>:null}
    {structured?<div className="kbw-v35-page-wrapper"><Suspense fallback={<p className="muted">Preparing rich editor…</p>}>
      <StructuredPageEditor pageId={page.id} nodeId={owner.id} nodeKind={owner.kind as NodeDTO['kind']} projectId={node.id}
        targetBlockId={new URLSearchParams(window.location.search).get('block')}
        initialHtml={draft.html} initialJson={page.documentJson}
        toolbarTarget={toolbarTarget}
        onReady={json=>{jsonDraft.current=json;}}
        onHtmlChange={html=>{htmlDraft.current=html;}}
        onLegacyLoss={()=>{if(!dirtyRef.current){setLegacyKept(true);setStructured(false);}}}
        onChange={changeJson}/></Suspense>
    </div>:<NoteEditor nodeId={owner.id} ordinal={1} draft={draft} toolbarTarget={toolbarTarget} canvasMode
      titleProblem={error&&!draft.title.trim()?'Title required':null}
      unconfirmedWriteId={page.unconfirmedWriteIds?.[0]??null}
      legacy={false} lastModifiedAt={page.updated_at}
      onTitle={(_,title)=>change('title',title)} onHtml={(_,html)=>change('html',html)}
      onToggle={()=>setDraft(d=>({...d,expanded:!d.expanded}))}
      onDelete={()=>void remove()}/>}
  </div>;
}

export function NotebookV3({node}:{node:NodeDTO}) {
  const path=useAppPath();
  const params=new URLSearchParams(path.split('?')[1]??'');
  const sectionId=params.get('section');
  const pageId=params.get('page');
  const legacyNote=params.get('note');
  const eventId=params.get('event');
  const mode=params.get('view')==='timeline'||params.get('mode')==='timeline'?'timeline':'pages';
  const [search,setSearch]=useState('');
  // ?source=<item> (from an L2 box or an old L2/L3 Notes link) presets the level filter.
  const sourceParam=params.get('source');
  const [pageSource,setPageSource]=useState(sourceParam??'');
  const [pageOffset,setPageOffset]=useState(0);
  const [showArchived,setShowArchived]=useState(false);
  const [showArchivedEvents,setShowArchivedEvents]=useState(false);
  const [,setSearchOpen]=useState(false);
  const [toolbarHost,setToolbarHost]=useState<HTMLDivElement|null>(null);
  const [source,setSource]=useState(node.id);
  const [kind,setKind]=useState('');
  const [dateFrom,setDateFrom]=useState('');
  const [dateTo,setDateTo]=useState('');
  const [eventOffset,setEventOffset]=useState(0);
  const [selectedEvent,setSelectedEvent]=useState<EventEntry|null>(null);
  const [error,setError]=useState('');
  const [sidebarOpen,setSidebarOpen]=useState(false);
  const [menuPageId,setMenuPageId]=useState<string|null>(null);
  const [historyRequest,setHistoryRequest]=useState<{pageId:string;seq:number}|null>(null);
  const [pageMenuOpen,setPageMenuOpen]=useState(false);
  const [,setSectionActionsOpen]=useState(false);
  const [archivedSectionsOpen,setArchivedSectionsOpen]=useState(false);
  const [linkedOpen,setLinkedOpen]=useState(params.get('view')==='linked');
  const [focusedTimelinePage,setFocusedTimelinePage]=useState<TimelineEntry|null>(null);
  const [findOpen,setFindOpen]=useState(false);
  const [menuPlace,setMenuPlace]=useState<'tree'|'bar'>('tree');
  const [sectionMenuId,setSectionMenuId]=useState<string|null>(null);
  const [dropTarget,setDropTarget]=useState<string|null>(null);
  const [reloadSeq,setReloadSeq]=useState(0);
  const [treeHidden,setTreeHiddenState]=useState(()=>{try{return localStorage.getItem('kbw:v310:notes-tree-hidden')==='1';}catch{return false;}});
  const setTreeHidden=(hidden:boolean)=>{setTreeHiddenState(hidden);try{localStorage.setItem('kbw:v310:notes-tree-hidden',hidden?'1':'0');}catch{/* blocked */}};
  const dragId=useRef<string|null>(null);
  const [openSet,setOpenSet]=useStoredSet('kbw:v310:notes-open:'+node.id);
  const [closed,setClosed]=useStoredSet('kbw:v310:notes-closed:'+node.id);
  useEffect(()=>{
    // Ctrl/Cmd+J opens notebook search wherever the Notes view is shown.
    const onKey=(event:KeyboardEvent)=>{
      if((event.ctrlKey||event.metaKey)&&!event.altKey&&!event.shiftKey&&event.key.toLowerCase()==='j'){event.preventDefault();setFindOpen(true);}
    };
    window.addEventListener('keydown',onKey);
    return ()=>window.removeEventListener('keydown',onKey);
  },[]);
  useEffect(()=>{
    // Legacy ?view=linked is a foldout inside the Pages drawer, including
    // on narrow mobile layouts where the Pages sidebar is normally hidden.
    if(new URLSearchParams(path.split('?')[1]??'').get('view')==='linked'){
      setLinkedOpen(true);
      setSidebarOpen(true);
    }
  },[path]);
  const status=useQuery<NotebookStatus>('notebook-status',signal=>get('notebook-status',{}, {signal}));
  const v36=useQuery<{ready:boolean}>('notebook-v36-status',signal=>get('notebook-v36-status',{}, {signal}));
  const v35=useQuery<{ready:boolean}>('notebook-v35-status',signal=>get('notebook-v35-status',{}, {signal}));
  const sections=useQuery<SectionsResponse>('notebook-sections:'+node.id,
    signal=>get('notebook-sections',{id:node.id},{signal}));
  const tree=useQuery<TreeView>('tree',signal=>get('tree',{}, {signal}));
  const v39=useQuery<{ready:boolean}>('notebook-v39-status',signal=>get('notebook-v39-status',{}, {signal}));
  const v39Ready=v39.data?.ready===true;
  /** Older databases (or a failed status call): flat page lists, first page opens. */
  const v39Legacy=!v39Ready&&(v39.data!==undefined||v39.status==='error');
  const treeQuery=useQuery<{items:TreePage[];truncated:boolean}>('notebook-pages:tree:'+node.id,
    signal=>get('notebook-v39-tree',{id:node.id},{signal}),{enabled:v39Ready});
  /** The L2 Section for an item: its own (L2) or its parent's (L3). */
  function autoSectionFor(id:string|null):Section|undefined{
    if(!id)return undefined;
    const list=sections.data?.sections??[];
    const parent=tree.data?.nodes.find(n=>n.id===id)?.parentId;
    return list.find(x=>x.autoFor===id)??(parent?list.find(x=>x.autoFor===parent):undefined);
  }
  const project=sections.data?.project;
  /** Shared Sections are managed only from the L1 project Notebook. */
  const manage=!project||project.manageable;
  const archivedSections=useQuery<SectionsResponse>('notebook-sections-archived:'+node.id,
    signal=>get('notebook-sections',{id:node.id,archived:'1'},{signal}),
    {enabled:archivedSectionsOpen&&status.data?.version===4});
  const journal=sections.data?.sections.find(section=>section.role==='journal');
  // V3.11: the Journal is its own tab, so Notes opens on the first real Section.
  const v36Ready=v36.data?.ready===true;
  const fallbackSection=v36Ready?sections.data?.sections.find(section=>section.role!=='journal'):(journal??sections.data?.sections[0]);
  const currentSection=(mode==='timeline'&&journal)
    ?journal:(sections.data?.sections.find(section=>section.id===sectionId)??autoSectionFor(sourceParam)??fallbackSection??null);
  const mapped=useQuery<{id?:string}>('notebook-v36-legacy:'+node.id+':'+(pageId??legacyNote??'none'),
    signal=>get('notebook-v36-event',{id:node.id,page:pageId,note:legacyNote},{signal}),
    {enabled:v36.data?.ready===true&&Boolean(pageId||legacyNote)&&!eventId});
  const isJournal=currentSection?.role==='journal';
  const resolvingLegacy=v36.data?.ready===true&&Boolean(pageId||legacyNote)&&!eventId&&!mapped.data&&mapped.status!=='error';
  const unified=v36.data?.ready===true&&(Boolean(eventId||params.get('draft')||mapped.data?.id)||mode==='timeline'||(isJournal&&!pageId&&!legacyNote));
  // Journal links (old /notes?view=timeline&event=…, Journal pages) now open the Journal tab.
  const onNotesTab=(path.split('?')[0]??'').endsWith('/notes');
  useEffect(()=>{
    if(!unified||!onNotesTab)return;
    const next=new URLSearchParams(path.split('?')[1]??'');
    for(const key of ['view','mode','section'])next.delete(key);
    navigate(nodePath(node.id,'journal')+(next.toString()?'?'+next.toString():''),{replace:true});
  },[unified,onNotesTab,path,node.id]);
  const pages=useQuery<PagesResponse>(
    'notebook-pages:'+node.id+':'+(currentSection?.id??'none')+':'+pageOffset+':'+search+':'+showArchived+':'+pageSource,
    signal=>get('notebook-pages',{id:node.id,section:currentSection?.id,limit:40,offset:pageOffset,q:search,archived:showArchived?'1':undefined,source:pageSource||undefined},{signal}),
    {enabled:mode==='pages'&&!unified&&!resolvingLegacy&&Boolean(currentSection)&&(showArchived||v39Legacy)});
  // V3.10: a Section without ?page= shows its pages as cards (older builds opened the first page).
  const actualPageId=showArchived?null:(pageId??(!legacyNote&&v39Legacy?pages.data?.items[0]?.id:null)??null);
  const detail=useQuery<Page>('notebook-page:'+node.id+':'+(actualPageId??legacyNote??'none'),
    async signal=>{
      const data=await get<Page>('notebook-page',{id:node.id,page:actualPageId,note:!actualPageId?legacyNote:null},{signal});
      return data;
    },{enabled:mode==='pages'&&!unified&&!resolvingLegacy&&!showArchived&&Boolean(actualPageId||legacyNote)});
  const events=useQuery<TimelineResponse>(
    'notebook-timeline:'+node.id+':'+status.data?.version+':'+showArchivedEvents+':'+source+':'+kind+':'+dateFrom+':'+dateTo+':'+eventOffset,
    async signal=>{
      if(status.data?.version===4)return get<TimelineResponse>('notebook-timeline',
        {id:node.id,source,kind,from:dateFrom,to:dateTo,offset:eventOffset,limit:40,
          archived:showArchivedEvents?'1':undefined},{signal});
      const old=await get<{items:EventEntry[];total:number;rootId:string;limit:number;offset:number}>(
        'notebook-events',{id:node.id,source,kind,from:dateFrom,to:dateTo,offset:eventOffset,limit:40},{signal});
      return {...old,items:old.items.map(event=>({
        key:'event:'+event.id,type:'event' as const,pageId:null,eventId:event.id,
        pageOwnerId:null,eventOwnerId:event.owner_id,pageRevision:null,eventRevision:event.revision,
        date:event.event_date,eventTime:event.event_time,title:event.title,kind:event.kind,
        sourcePath:event.sourcePath,linkedPageIds:event.pageIds,linkedTaskIds:event.taskIds,
      }))};
    },{enabled:mode==='timeline'&&!unified&&Boolean(status.data)});
  const eventDetail=useQuery<EventEntry>('notebook-event:'+node.id+':'+(eventId??'none'),
    signal=>get('notebook-event',{id:node.id,event:eventId},{signal}),
    {enabled:mode==='timeline'&&!unified&&Boolean(eventId)});
  const currentPage=detail.data;
  const focusedPageDetail=useQuery<Page>(
    'notebook-timeline-page:'+node.id+':'+(focusedTimelinePage?.pageId??'none'),
    signal=>get('notebook-page',{id:focusedTimelinePage?.pageOwnerId,page:focusedTimelinePage?.pageId},{signal}),
    {enabled:mode==='timeline'&&Boolean(focusedTimelinePage?.pageId)});
  useEffect(()=>{
    if(!unified&&!resolvingLegacy&&mode==='pages' && currentPage && !hasUnsavedDraft() &&
       (legacyNote || (pageId&&sectionId!==currentPage.section_id))){
      navigate(pageUrl(node.id,currentPage.section_id,currentPage.id),{replace:true});
    }
  },[mode,currentPage,legacyNote,pageId,sectionId,node.id,unified,resolvingLegacy]);
  const switchMode=(next:'pages'|'timeline')=>{
    setError('');setSelectedEvent(null);setFocusedTimelinePage(null);
    navigate(nodePath(node.id,'notes')+(next==='pages'?
      (journal?'?section='+encodeURIComponent(journal.id):currentSection?'?section='+encodeURIComponent(currentSection.id):''):
      '?view=timeline'));
  };
  const selectSection=(section:string)=>{
    setMenuPageId(null);setPageMenuOpen(false);setSectionActionsOpen(false);
    setArchivedSectionsOpen(false);
    setPageOffset(0);setSearch('');setSearchOpen(false);setShowArchived(false);setSidebarOpen(true);
    setFocusedTimelinePage(null);
    // Keep an item filter (?source=) while moving between Sections and the Journal.
    const keep=pageSource&&pageSource!=='self'?pageSource:null;
    if(!keep)setPageSource('');
    navigate(pageUrl(node.id,section)+(keep?'&source='+encodeURIComponent(keep):''));
  };
  const selectPage=(id:string,section?:string)=>{
    setShowArchived(false);
    setMenuPageId(null);setPageMenuOpen(false);setSidebarOpen(false);navigate(pageUrl(node.id,section??currentSection?.id,id));
  };
  const updateList=()=>{
    // Project Notebook Sections are shared by every level of the L1, so refresh all of them.
    if(project){invalidate('notebook-pages:');invalidate('notebook-sections:');return;}
    invalidate('notebook-pages:'+node.id);invalidate('notebook-sections:'+node.id);
  };
  const execute=async(action:string,body:object)=>{
    setError('');
    try{const result=await post<Record<string,unknown>>(action,body);updateList();return result;}
    catch(err){setError('Operation failed: '+describeError(err));return null;}
  };
  const permanentlyDelete=async(kind:NotebookDeleteKind,ownerId:string,targetId:string,
    after:()=>void)=>{
    if(hasUnsavedDraft()){setError('Save or discard unsaved Notes edits before permanently deleting data.');return;}
    setError('');
    try{
      const deleted=await permanentlyDeleteNotebookItem(kind,ownerId,targetId);
      if(!deleted)return;
      after();
      invalidate('notebook-');
    }catch(err){setError('Permanent deletion failed: '+(
      err instanceof Error && !('status' in err)?err.message:describeError(err)));}
  };
  const permanentlyDeleteSection=(section:Section)=>permanentlyDelete(
    'section',section.owner_id,section.id,()=>{
      setSectionActionsOpen(false);
      setArchivedSectionsOpen(false);
      if(currentSection?.id===section.id)navigate(nodePath(node.id,'notes'));
    });
  const permanentlyDeletePage=(meta:PageMeta)=>permanentlyDelete(
    'page',meta.owner_id,meta.id,()=>{
      setMenuPageId(null);setPageMenuOpen(false);
      if(actualPageId===meta.id)navigate(pageUrl(node.id,meta.section_id));
      if(pageOffset>0&&pages.data?.items.length===1)setPageOffset(n=>Math.max(0,n-40));
    });
  const permanentlyDeleteEvent=(event:EventEntry)=>permanentlyDelete(
    'event',event.owner_id,event.id,()=>{
      setSelectedEvent(null);setFocusedTimelinePage(null);
      navigate(nodePath(node.id,'notes')+'?view=timeline');
      if(eventOffset>0&&events.data?.items.length===1)setEventOffset(n=>Math.max(0,n-40));
    });
  const createSection=async()=>{
    const title=ask('New Section name');if(!title)return;
    const response=await execute('notebook-section-create',{id:node.id,title});
    const result=response?.section as Section|undefined;
    if(result)selectSection(result.id);
  };
  const renameNamedSection=async(section:Section)=>{
    if(section.role==='journal'||section.autoFor)return; // auto Sections follow their L2's title
    const title=ask('Rename Section',section.title);if(!title||title===section.title)return;
    await execute('notebook-section-rename',{id:node.id,sectionId:section.id,title});
  };
  const moveSectionBy=async(section:Section,direction:number)=>{
    if(!sections.data||section.role==='journal')return;
    const before=sections.data.sections.filter(x=>x.role!=='journal'&&!x.virtual).map(x=>x.id);
    const index=before.indexOf(section.id),neighbor=index+direction;
    if(index<0||neighbor<0||neighbor>=before.length)return;
    const reordered=[...before];[reordered[index],reordered[neighbor]]=[reordered[neighbor]!,reordered[index]!];
    await execute('notebook-section-reorder',{id:node.id,sectionId:section.id,ids:reordered,expectedIds:before});
  };
  const archiveSectionNow=async(section:Section)=>{
    if(section.role==='journal'||!window.confirm(
      'Archive this Section and hide its '+section.pageCount+' active Pages? All content can be restored.'))return;
    const response=await execute(status.data?.version===4?'notebook-section-archive':'notebook-section-delete',
      {id:node.id,sectionId:section.id,expectedUpdatedAt:section.updated_at});
    if(response&&currentSection?.id===section.id)navigate(nodePath(node.id,'notes'));
  };
  const restoreSection=async(id:string,expectedUpdatedAt:string)=>{
    const result=await execute('notebook-section-restore',
      {id:node.id,sectionId:id,expectedUpdatedAt});
    if(result){invalidate('notebook-sections-archived:'+node.id);selectSection(id);}
  };
  const restorePage=async(page:PageMeta)=>{
    if(!window.confirm('Restore this archived Page?'))return;
    const response=await execute('notebook-page-restore',{pageId:page.id,baseRevision:page.revision});
    if(response){setShowArchived(false);selectPage(page.id,page.section_id);}
  };
  const createPage=async(sectionId?:string,parentId?:string)=>{
    // No naming prompt: the Page takes its title from its first line on the first save.
    if(hasUnsavedDraft()){setError('Save or discard current edits before adding a page.');return;}
    const target=sectionId??(isJournal&&v36.data?.ready?undefined:currentSection?.id);
    const response=await execute('notebook-page-create',
      {id:node.id,sectionId:target,title:UNTITLED,...(parentId?{parentPageId:parentId}:{}),
       ...(isJournal&&!sectionId?{timelineDate:dateToday()}:{})});
    if(parentId)setClosed(c=>{const n=new Set(c);n.delete(parentId);return n;});
    const page=response?.page as Page|undefined;
    if(page)selectPage(page.id,page.section_id);
  };
  const quick=async()=>{
    const title=ask('Quick Capture title','Quick Note · '+dateToday());if(!title)return;
    const response=await execute('notebook-quick-capture',{id:node.id,title,eventDate:dateToday()});
    const page=response?.page as Page|undefined;
    if(page){invalidate('notebook-events:');invalidate('notebook-timeline:');selectPage(page.id,page.section_id);}
  };
  const createEvent=async(page?:Page)=>{
    if(v36.data?.ready){try{await startEventDraft(node.id,page?.id);}catch(err){setError(describeError(err));}return;}
    const title=ask('Timeline Event title',page?.title??'Project update');if(!title)return;
    const date=ask('Event Date (YYYY-MM-DD)',dateToday());if(!date)return;
    const select=ask('Event type: journal, meeting, decision, milestone or other','milestone');
    if(!select)return;
    const response=await execute('notebook-event-create',{id:node.id,title,eventDate:date,
      kind:select.toLowerCase(),pageIds:page?[page.id]:[]});
    const event=response?.event as EventEntry|undefined;
    if(event){invalidate('notebook-events:');invalidate('notebook-timeline:');if(!page){
      navigate(nodePath(node.id,'notes')+'?view=timeline&event='+encodeURIComponent(event.id));
    }setSelectedEvent(event);}
  };
  const linkPage=async(page:PageMeta)=>{
    if(hasUnsavedDraft()){setError('Save your current Page before changing its links.');return;}
    const treeView=tree.data??await get<TreeView>('tree');
    const targets=treeView.nodes.filter(n=>n.id!==page.owner_id&&isSameProject(treeView,node.id,n.id));
    const picked=ask('Link this Page to a Node ID (same L1 project):\n'+targets.map(n=>n.id+' · '+n.title).join('\n').slice(0,1500));
    if(!picked)return;
    await execute('notebook-page-link',{pageId:page.id,targetNodeId:picked});
    invalidate('notebook-page:'+node.id+':'+page.id);
    setPageMenuOpen(false);
  };
  const renamePage=async(meta:PageMeta)=>{
    if(hasUnsavedDraft()){setError('Save your current draft before renaming another Page.');return;}
    const title=ask('Rename Page',meta.title);if(!title||title===meta.title)return;
    try{
      const original=await get<Page>('notebook-page',{id:node.id,page:meta.id});
      if(original.revision!==meta.revision){setError('This Page changed elsewhere. Refresh before renaming.');return;}
      const result=await execute('notebook-page-save',{pageId:meta.id,baseRevision:original.revision,title,html:original.html});
      if(result){invalidate('notebook-page:'+node.id+':'+meta.id);setMenuPageId(null);}
    }catch(err){setError('Rename failed: '+describeError(err));}
  };
  const archivePage=async(meta:PageMeta)=>{
    if(hasUnsavedDraft()){setError('Save or discard current Page edits before archiving.');return;}
    if(!window.confirm('Archive this Page? It can be restored later.'))return;
    const response=await execute('notebook-page-archive',{pageId:meta.id,baseRevision:meta.revision});
    if(response){setMenuPageId(null);if(actualPageId===meta.id)navigate(pageUrl(node.id,meta.section_id));}
  };
  const showPageHistory=(meta:PageMeta)=>{
    if(meta.id!==actualPageId)selectPage(meta.id,meta.section_id);
    setHistoryRequest(n=>({pageId:meta.id,seq:(n?.seq??0)+1}));setMenuPageId(null);
  };
  const restoreEvent=async(event:EventEntry)=>{
    if(!window.confirm('Restore this archived Event with its original ID and history?'))return;
    try{
      await post('notebook-event-restore',{eventId:event.id,baseRevision:event.revision});
      invalidate('notebook-event:'+node.id+':'+event.id);invalidate('notebook-timeline:');
      invalidate('notebook-events:');setSelectedEvent(null);
    }catch(err){setError('Event Restore failed: '+describeError(err));}
  };
  const changeTimelineDate=async(item:TimelineEntry,day:string)=>{
    if(!item.pageId||!item.pageRevision||!day)return;
    if(hasUnsavedDraft()){setError('Save or discard current edits before changing Timeline Date.');return;}
    try{
      const result=await post<{page:Page;event?:EventEntry}>('notebook-page-timeline-date-set',{
        pageId:item.pageId,baseRevision:item.pageRevision,timelineDate:day,
        ...(item.type==='paired'?{linkedEventId:item.eventId,eventBaseRevision:item.eventRevision}:{})
      });
      invalidate('notebook-timeline:');invalidate('notebook-page:');
      setFocusedTimelinePage({...item,date:day,pageRevision:result.page.revision,
        eventRevision:result.event?.revision??item.eventRevision});
    }catch(err){setError('Timeline Date was not saved: '+describeError(err));}
  };
  const moveMenuPage=async(page:PageMeta,section:string)=>{
    if(section===page.section_id)return;
    if(hasUnsavedDraft()){setError('Save or discard current edits before moving a Page.');return;}
    const response=await execute('notebook-page-move',{pageId:page.id,sectionId:section,baseRevision:page.revision});
    if(response)selectPage(page.id,section);
  };
  // ---------------- V3.10 Quiet-style shell: one tree on the left, the page on the right.
  const sectionList=sections.data?.sections??[];
  const named=sectionList.filter(x=>x.role!=='journal'&&!x.autoFor);
  const autos=sectionList.filter(x=>x.role!=='journal'&&x.autoFor);
  const sourceOwners=(()=>{
    if(!pageSource)return null;
    if(pageSource==='self')return new Set([node.id]);
    const set=new Set<string>([pageSource]);
    let grew=true;
    while(grew){grew=false;for(const n of tree.data?.nodes??[])if(n.parentId&&set.has(n.parentId)&&!set.has(n.id)){set.add(n.id);grew=true;}}
    return set;
  })();
  const treeItems:TreePage[]=v39Ready
    ?(treeQuery.data?.items??[]).filter(p=>!sourceOwners||sourceOwners.has(p.owner_id))
    :(pages.data?.items??[]).map(p=>({...p,parentId:null}));
  const pageTree=buildTree(treeItems);
  const crumbs=ancestorsOf(treeItems,actualPageId);
  const sectionOpen=(id:string)=>id===currentSection?.id?!closed.has(id):openSet.has(id);
  const pageOpen=(id:string)=>!closed.has(id)||crumbs.some(a=>a.id===id);
  const toggleOpen=(id:string,isSection:boolean,current:boolean)=>{
    const flip=(set:Set<string>)=>{const next=new Set(set);if(next.has(id))next.delete(id);else next.add(id);return next;};
    if(isSection&&id!==currentSection?.id)setOpenSet(flip(openSet));
    else setClosed(flip(closed));
    void current;
  };
  const metaOf=(p:TreePage):PageMeta=>({...p,legacy_id:null});
  const siblingsOf=(p:TreePage)=>pageTree.get(p.section_id)?.get(p.parentId??'')??[];
  const structure=async(action:string,body:object)=>{
    if(hasUnsavedDraft()){setError('Save or discard current edits before moving pages.');return false;}
    const result=await execute(action,body);
    invalidate('notebook-pages:');
    return Boolean(result);
  };
  const nest=(p:TreePage,parent:string|null)=>structure('notebook-page-nest',{pageId:p.id,parentPageId:parent});
  const indent=(p:TreePage)=>{const sib=siblingsOf(p);const i=sib.findIndex(x=>x.id===p.id);
    if(i>0){void nest(p,sib[i-1]!.id).then(ok=>{if(ok)setClosed(c=>{const n=new Set(c);n.delete(sib[i-1]!.id);return n;});});}};
  const outdent=(p:TreePage)=>{if(!p.parentId)return;const parent=treeItems.find(x=>x.id===p.parentId);void nest(p,parent?.parentId??null);};
  const shift=(p:TreePage,direction:number)=>{
    const sib=siblingsOf(p);const i=sib.findIndex(x=>x.id===p.id);const other=sib[i+direction];
    if(!other)return;
    const order=treeItems.filter(x=>x.section_id===p.section_id).sort((a,b)=>a.position-b.position||a.id.localeCompare(b.id)).map(x=>x.id);
    const a=order.indexOf(p.id),b=order.indexOf(other.id);
    const next=[...order];[next[a],next[b]]=[next[b]!,next[a]!];
    void structure('notebook-page-reorder',{id:node.id,sectionId:p.section_id,ids:next,expectedIds:order});
  };
  const dropOn=async(targetSection:string,targetPage:TreePage|null)=>{
    const id=dragId.current;dragId.current=null;setDropTarget(null);
    const page=treeItems.find(x=>x.id===id);
    if(!page||page.id===targetPage?.id)return;
    if(targetPage&&ancestorsOf(treeItems,targetPage.id).some(a=>a.id===page.id)){setError('A page cannot go inside its own sub-page.');return;}
    if(targetSection!==page.section_id){
      if(!await structure('notebook-page-move',{pageId:page.id,sectionId:targetSection,baseRevision:page.revision}))return;
      if(targetPage)await structure('notebook-page-nest',{pageId:page.id,parentPageId:targetPage.id});
    }else if(targetPage?.id!==page.parentId)await nest(page,targetPage?.id??null);
  };
  const pageMenu=(meta:PageMeta)=>{
    const item=treeItems.find(x=>x.id===meta.id);
    return <div className="notebook-page-context" role="menu" aria-label={'Page actions for '+meta.title}
      onKeyDown={event=>{if(event.key==='Escape'){setPageMenuOpen(false);setMenuPageId(null);}}}>
      <div className="notebook-page-context-title">{meta.title}</div>
      {!showArchived?<>
        <button type="button" role="menuitem" onClick={()=>void renamePage(meta)}>Rename Page</button>
        {v39Ready&&item?<>
          <button type="button" role="menuitem" onClick={()=>{setPageMenuOpen(false);void createPage(item.section_id,item.id);}}>Add sub-page</button>
          <button type="button" role="menuitem" disabled={siblingsOf(item)[0]?.id===item.id} onClick={()=>{setPageMenuOpen(false);indent(item);}}>Indent (make sub-page)</button>
          <button type="button" role="menuitem" disabled={!item.parentId} onClick={()=>{setPageMenuOpen(false);outdent(item);}}>Outdent</button>
          <button type="button" role="menuitem" onClick={()=>{setPageMenuOpen(false);shift(item,-1);}}>Move up</button>
          <button type="button" role="menuitem" onClick={()=>{setPageMenuOpen(false);shift(item,1);}}>Move down</button>
        </>:null}
        <button type="button" role="menuitem" onClick={()=>{setPageMenuOpen(false);showPageHistory(meta);}}>Version history</button>
        <button type="button" role="menuitem" onClick={()=>{void createEvent(meta as Page);setPageMenuOpen(false);}}>Link to Timeline Event</button>
        <button type="button" role="menuitem" onClick={()=>void linkPage(meta)}>Link to Level</button>
        <label className="notebook-context-move">Move to Section
          <select aria-label="Move Page to Section" value={meta.section_id}
            onChange={event=>{void moveMenuPage(meta,event.target.value);setPageMenuOpen(false);}}>
            {(sections.data?.moveTargets??sectionList.filter(x=>!v36.data?.ready||x.role!=='journal')).map(x=><option value={x.id} key={x.id}>{x.title}</option>)}
          </select>
        </label>
        <button type="button" role="menuitem" onClick={()=>void archivePage(meta)}>Archive Page</button>
      </>:<button type="button" role="menuitem" onClick={()=>void restorePage(meta)}>Restore Page</button>}
      <button type="button" role="menuitem" className="kbw-notebook-delete-danger"
        onClick={()=>void permanentlyDeletePage(meta)}>Delete Page Permanently…</button>
      <button type="button" role="menuitem" onClick={()=>{setPageMenuOpen(false);setMenuPageId(null);}}>Close Menu</button>
    </div>;
  };
  const renderPages=(sectionId:string,parent:string,depth:number):ReactNode=>(pageTree.get(sectionId)?.get(parent)??[]).map(p=>{
    const kids=(pageTree.get(sectionId)?.get(p.id)??[]).length;
    const open=kids>0&&pageOpen(p.id);
    return <div key={p.id} className="nq-node" role="treeitem" aria-expanded={kids?open:undefined} aria-selected={p.id===actualPageId}>
      <div className={'nq-row nq-page-row'+(p.id===actualPageId?' is-current':'')+(dropTarget===p.id?' is-drop':'')}
        style={{paddingInlineStart:10+depth*14}} draggable={v39Ready}
        onDragStart={event=>{dragId.current=p.id;event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',p.id);}}
        onDragOver={event=>{if(dragId.current&&dragId.current!==p.id){event.preventDefault();setDropTarget(p.id);}}}
        onDragLeave={()=>setDropTarget(t=>t===p.id?null:t)}
        onDrop={event=>{event.preventDefault();void dropOn(p.section_id,p);}}
        onContextMenu={event=>{event.preventDefault();setMenuPageId(p.id);setMenuPlace('tree');setPageMenuOpen(true);}}>
        {kids?<button type="button" className="nq-caret" aria-label={(open?'Collapse ':'Expand ')+p.title}
          onClick={()=>toggleOpen(p.id,false,open)}><Icon name={open?'chevron-down':'chevron-right'} size={13}/></button>:<span className="nq-caret-gap"/>}
        <button type="button" className="nq-row-main" aria-current={p.id===actualPageId?'page':undefined}
          onClick={()=>selectPage(p.id,p.section_id)} onDoubleClick={()=>void renamePage(metaOf(p))} title={p.ownerTitle?'L'+p.ownerDepth+' · '+p.ownerTitle:p.title}>
          <span className="nq-row-title">{p.title}</span>
          {p.ownerTitle&&depth===0?<em className="nq-row-level">{'L'+(p.ownerDepth??'')}</em>:null}
        </button>
        <span className="nq-row-actions">
          {v39Ready&&manage?<button type="button" aria-label={'Add sub-page to '+p.title} title="Add sub-page" onClick={()=>void createPage(p.section_id,p.id)}><Icon name="plus" size={13}/></button>:null}
          <button type="button" className="notebook-page-more" aria-label={'Page actions: '+p.title}
            aria-expanded={menuPageId===p.id&&pageMenuOpen}
            onClick={()=>{setMenuPageId(p.id);setMenuPlace('tree');setPageMenuOpen(v=>menuPageId===p.id?!v:true);}}>⋯</button>
        </span>
      </div>
      {pageMenuOpen&&menuPlace==='tree'&&menuPageId===p.id?pageMenu(metaOf(p)):null}
      {open?<div role="group">{renderPages(sectionId,p.id,depth+1)}</div>:null}
    </div>;
  });
  const sectionRow=(x:Section)=>{
    // With the unified Journal (V3.6) the Journal opens its own timeline; before that it holds pages.
    const isJ=x.role==='journal'&&v36.data?.ready===true;
    const journalRole=x.role==='journal';
    const current=isJ?(isJournal||unified):currentSection?.id===x.id&&!unified;
    const open=!isJ&&sectionOpen(x.id);
    const count=(pageTree.get(x.id)?.get('')??[]).length;
    const canManage=manage&&!journalRole&&!x.autoFor&&!x.virtual;
    return <div key={x.id} className="nq-node nq-section" role="treeitem" aria-expanded={isJ?undefined:open}>
      <div className={'nq-row nq-section-row'+(current&&!actualPageId?' is-current':'')+(dropTarget===x.id?' is-drop':'')}
        data-auto={x.autoFor?'true':undefined} data-virtual={x.virtual?'true':undefined}
        onDragOver={event=>{if(dragId.current&&!isJ){event.preventDefault();setDropTarget(x.id);}}}
        onDragLeave={()=>setDropTarget(t=>t===x.id?null:t)}
        onDrop={event=>{event.preventDefault();if(!isJ)void dropOn(x.id,null);}}
        onContextMenu={event=>{if(!canManage)return;event.preventDefault();setSectionMenuId(x.id);}}>
        {!isJ&&(count||x.pageCount)?<button type="button" className="nq-caret" aria-label={(open?'Collapse ':'Expand ')+x.title}
          onClick={()=>toggleOpen(x.id,true,open)}><Icon name={open?'chevron-down':'chevron-right'} size={13}/></button>:<span className="nq-caret-gap"/>}
        <button type="button" className="nq-row-main" aria-current={current&&!actualPageId?'page':undefined}
          title={isJ?'Journal: meetings, updates and decisions on a timeline':x.autoFor?'Workstream Section · created automatically'+(x.virtual?' when you add its first page':''):x.title}
          onClick={()=>{selectSection(x.id);if(!isJ&&!open)toggleOpen(x.id,true,open);}}
          onDoubleClick={()=>{if(canManage)void renameNamedSection(x);}}>
          <Icon name={journalRole?'history':x.autoFor?'blocks':'folder'} size={14}/>
          <span className="nq-row-title">{journalRole?'Journal':x.title}</span>
        </button>
        <span className="nq-row-actions">
          {!isJ&&!node.archivedAt?<button type="button" aria-label={'New page in '+x.title} title="New page" onClick={()=>void createPage(x.id)}><Icon name="plus" size={13}/></button>:null}
          {canManage?<button type="button" aria-label={'Section actions: '+x.title} aria-expanded={sectionMenuId===x.id}
            onClick={()=>setSectionMenuId(id=>id===x.id?null:x.id)}>⋯</button>:null}
        </span>
      </div>
      {sectionMenuId===x.id&&canManage?<div className="notebook-section-menu nq-section-menu" role="group" aria-label="Section actions"
        onKeyDown={event=>{if(event.key==='Escape')setSectionMenuId(null);}}>
        <button type="button" onClick={()=>{setSectionMenuId(null);void renameNamedSection(x);}}>Rename Section</button>
        <button type="button" onClick={()=>{setSectionMenuId(null);void moveSectionBy(x,-1);}}>Move Up</button>
        <button type="button" onClick={()=>{setSectionMenuId(null);void moveSectionBy(x,1);}}>Move Down</button>
        <button type="button" onClick={()=>{setSectionMenuId(null);void archiveSectionNow(x);}}>Archive Section &amp; Pages</button>
        <button type="button" className="kbw-notebook-delete-danger" onClick={()=>{setSectionMenuId(null);void permanentlyDeleteSection(x);}}>Delete Section Permanently…</button>
        <button type="button" onClick={()=>setSectionMenuId(null)}>Close</button>
      </div>:null}
      {open?<div role="group">{renderPages(x.id,'',1)}
        {!count&&!x.pageCount?<p className="nq-empty-row" style={{paddingInlineStart:38}}>No pages</p>:null}</div>:null}
    </div>;
  };
  const sourceTitle=pageSource==='self'?node.title:tree.data?.nodes.find(n=>n.id===pageSource)?.title;
  const openCard=(p:{id:string;section_id:string})=>selectPage(p.id,p.section_id);
  return <section className="notebook-v3 notebook-quiet" data-notebook-node={node.id}>
    <h2 className="visually-hidden">{node.title} · Notes</h2>
    {error?<div role="alert" className="notebook-error">{error}<button type="button" className="btn btn-icon" aria-label="Dismiss" onClick={()=>setError('')}><Icon name="close" size={13}/></button></div>:null}
    <div className={treeHidden?'nq-layout is-tree-hidden':'nq-layout'}>
      <aside className={sidebarOpen?'nq-sidebar is-open':'nq-sidebar'} aria-label="Notebook">
        <div className="nq-side-tools">
          <button type="button" className="nq-side-search" onClick={()=>setFindOpen(true)}>
            <Icon name="search" size={14}/><span>Search</span><kbd>Ctrl J</kbd></button>
          {!node.archivedAt?<button type="button" className="nq-side-new" aria-label="Add Page" title="New page in the current Section"
            onClick={()=>void createPage()}><Icon name="edit" size={14}/><span>New page</span></button>:null}
        </div>
        {pageSource?<div className="nq-filter-chip" role="status">Only: {sourceTitle??'selected item'}
          <button type="button" aria-label="Show all levels" onClick={()=>{setPageSource('');navigate(pageUrl(node.id,currentSection?.id,actualPageId));}}><Icon name="close" size={12}/></button></div>:null}
        <nav className="nq-tree" role="tree" aria-label="Notebook Sections">
          {v36Ready?null:sectionList.filter(x=>x.role==='journal').map(sectionRow)}
          {named.length||manage?<div className="nq-group">Sections</div>:null}
          {named.map(sectionRow)}
          {manage?<button type="button" className="nq-add-section" aria-label="Add Section" onClick={()=>void createSection()}>
            <Icon name="plus" size={13}/> Section</button>:null}
          {autos.length?<div className="nq-group">Workstreams</div>:null}
          {autos.map(sectionRow)}
        </nav>
        <div className="nq-side-foot">
          <button type="button" className={showArchived?'nq-foot-link is-active':'nq-foot-link'} aria-pressed={showArchived}
            aria-label={showArchived?'Show active Pages':'Show archived Pages'}
            onClick={()=>{setShowArchived(v=>!v);setPageOffset(0);}}><Icon name="archive" size={13}/> Archived pages</button>
          {manage&&status.data?.version===4?<button type="button" className="nq-foot-link" aria-expanded={archivedSectionsOpen}
            onClick={()=>setArchivedSectionsOpen(v=>!v)}><Icon name="folder" size={13}/> Archived sections</button>:null}
          {archivedSectionsOpen&&status.data?.version===4?<div className="notebook-v34-archived-sections">
            {(archivedSections.data?.sections??[]).map(x=><div key={x.id} className="kbw-notebook-archive-item">
              <button type="button" onClick={()=>void restoreSection(x.id,x.updated_at)}>Restore {x.title} ({x.pageCount} active Pages)</button>
              <button type="button" className="kbw-notebook-delete-danger" aria-label={'Delete archived Section permanently: '+x.title}
                onClick={()=>void permanentlyDeleteSection(x)}>Delete Permanently…</button>
            </div>)}
            {archivedSections.data?.sections.length===0?<span>No archived Sections</span>:null}
          </div>:null}
          <div className="notebook-v34-linked">
            <button type="button" className="notebook-v34-linked-toggle nq-foot-link" aria-expanded={linkedOpen} onClick={()=>setLinkedOpen(v=>!v)}>
              <Icon name="paperclip" size={13}/> Linked Pages ({sections.data?.linkedPages?.length??0})</button>
            {linkedOpen?<div className="notebook-v34-linked-list">
              {(sections.data?.linkedPages??[]).map(ref=><button type="button" key={ref.id}
                onClick={()=>navigate(pageUrl(ref.owner_id,ref.section_id,ref.id))}>
                {ref.title}<small>Open original · {ref.owner_id}</small></button>)}
              {!sections.data?.linkedPages?.length?<span>No linked Pages</span>:null}
            </div>:null}
          </div>
        </div>
      </aside>
      <div className="nq-main notebook-main">
    {!v36.data?.ready?<div className="notebook-v34-topline">
      <div className="notebook-v34-view-tabs" role="group" aria-label="Journal view">
        {isJournal||mode==='timeline'?<>
          <button type="button" aria-pressed={mode==='pages'} onClick={()=>switchMode('pages')}>Pages</button>
          <button type="button" aria-pressed={mode==='timeline'} onClick={()=>switchMode('timeline')}>Timeline</button>
        </>:null}
      </div>
      <div className="notebook-top-utilities">
        <button type="button" className="btn notebook-quick-capture"
          title="Add to Journal" aria-label="Add to Journal"
          onClick={()=>void quick()}><Icon name="plus" size={15}/><span>Add to Journal</span></button>
        {isJournal||mode==='timeline'?<button type="button" className="btn notebook-new-event"
          title="Create a standalone Timeline Event or Milestone"
          aria-label="New Event" onClick={()=>void createEvent()}>
          <Icon name="history" size={15}/><span>New Event</span></button>:null}
      </div>
    </div>:null}
    {unified&&onNotesTab?<p className="muted" role="status">Opening the Journal…</p>:null}
    {resolvingLegacy?<p className="muted">Resolving Notes link…</p>:null}
    {mode==='pages'&&!unified&&!resolvingLegacy?<div className="nq-page-area">
      <div className="nq-bar">
        <button type="button" className="btn btn-icon nq-tree-toggle" aria-pressed={!treeHidden}
          aria-label={treeHidden?'Show page tree':'Hide page tree'} title={treeHidden?'Show page tree':'Hide page tree (more room to write)'}
          onClick={()=>setTreeHidden(!treeHidden)}><Icon name="panel-left" size={15}/></button>
        <button type="button" className="btn notebook-pages-toggle" onClick={()=>setSidebarOpen(v=>!v)}><Icon name="list" size={14}/> Pages</button>
        <nav className="nq-crumbs" aria-label="Page path">
          <button type="button" onClick={()=>currentSection&&selectSection(currentSection.id)}>{currentSection?.role==='journal'?'Journal':currentSection?.title??'Notes'}</button>
          {currentPage&&!showArchived?<>{crumbs.map(a=><span key={a.id}><Icon name="chevron-right" size={12}/>
            <button type="button" onClick={()=>selectPage(a.id,a.section_id)}>{a.title}</button></span>)}
            <span><Icon name="chevron-right" size={12}/><strong>{currentPage.title}</strong></span></>:null}
          {showArchived?<span><Icon name="chevron-right" size={12}/><strong>Archived pages</strong></span>:null}
        </nav>
        {currentPage&&!showArchived?<span className="nq-bar-actions">
          <button type="button" className="btn btn-icon" aria-label="Version history" title="Version history"
            onClick={()=>showPageHistory(currentPage)}><Icon name="history" size={15}/></button>
          <button type="button" className="btn btn-icon" aria-label={'Page actions: '+currentPage.title}
            onClick={()=>{setMenuPageId(currentPage.id);setMenuPlace('bar');setPageMenuOpen(v=>!(v&&menuPlace==='bar'));}}>⋯</button>
          {pageMenuOpen&&menuPlace==='bar'&&menuPageId===currentPage.id?pageMenu(currentPage):null}
        </span>:null}
      </div>
      <div className="notebook-shared-toolbar" aria-label="Notebook formatting controls"
        hidden={!currentPage||showArchived} ref={setToolbarHost}/>
      {showArchived?<section className="nq-archived" aria-label="Archived pages">
        <p className="muted">Archived pages in {currentSection?.title??'this Section'} keep their content and history. Restore to edit them again.</p>
        {(pages.data?.items??[]).map(page=><div className="notebook-page-row nq-archived-row" key={page.id}>
          <strong>{page.title}</strong><small>{page.updated_at.slice(0,10)}</small>
          <button type="button" className="btn notebook-page-restore" onClick={()=>void restorePage(page)}>Restore</button>
          <button type="button" className="btn kbw-notebook-delete-danger" onClick={()=>void permanentlyDeletePage(page)}>Delete permanently…</button>
        </div>)}
        {pages.data&&pages.data.total===0?<p className="muted">No archived pages here.</p>:null}
      </section>:currentPage&&(currentPage.pageArchived||currentPage.sectionArchived)?
        <div className="notebook-v34-archived-notice" role="status">
          <strong>{currentPage.sectionArchived?'This Section is archived':'This Page is archived'}</strong>
          <p>Original content and Revision History are retained. Restore before editing.</p>
          <button className="btn btn-primary" type="button" onClick={()=>{
            if(currentPage.sectionArchived&&currentPage.sectionUpdatedAt){
              void restoreSection(currentPage.section_id,currentPage.sectionUpdatedAt);
            }else if(currentPage.pageArchived){void restorePage(currentPage);}
          }}>Restore {currentPage.sectionArchived?'Section':'Page'}</button>
          <div className="summary-html notebook-v34-readonly" dangerouslySetInnerHTML={{__html:safePreviewHtml(currentPage.html)}}/>
        </div>:
      currentPage?<div className="nq-page">
        <NotebookPageEditor key={currentPage.id+':'+reloadSeq} node={node} page={currentPage} toolbarTarget={toolbarHost}
          owner={{id:currentPage.owner_id,kind:currentPage.owner_id===node.id?node.kind:
            (tree.data?.nodes.find(n=>n.id===currentPage.owner_id)?.kind??node.kind)}}
          v35Ready={v35.data?.ready===true} historyRequest={historyRequest} onSaved={()=>updateList()}
          onRestored={()=>{setReloadSeq(n=>n+1);invalidate('notebook-page:'+node.id+':'+currentPage.id);}}
          onDeleted={()=>navigate(pageUrl(node.id,currentSection?.id))}/>
        {v39Ready?<PageCards nodeId={node.id} parentId={currentPage.id} title="Sub-pages" onOpen={openCard}
          onNew={manage?()=>void createPage(currentPage.section_id,currentPage.id):undefined}/>:null}
        {v39Ready?<Backlinks nodeId={node.id} pageId={currentPage.id}/>:null}
      </div>:
      actualPageId&&detail.status!=='error'?<p className="muted" role="status">Loading page…</p>:
      detail.status==='error'?<p role="alert" className="notebook-error">Unable to load this page. Refresh to retry.</p>:
      currentSection&&v39Ready?<PageCards nodeId={node.id} sectionId={currentSection.virtual?undefined:currentSection.id}
        title={currentSection.title} onOpen={openCard} onNew={!node.archivedAt?()=>void createPage(currentSection.id):undefined}
        empty={currentSection.virtual?'This workstream has no pages yet.':'This Section has no pages yet.'}/>:
      currentSection?.virtual?<div className="nq-cards-empty"><p>This workstream has no pages yet.</p>
        <button type="button" className="btn btn-primary notebook-empty-add-page" aria-label="Add Page to empty Section" onClick={()=>void createPage(currentSection.id)}>
          <Icon name="edit" size={15}/> New page</button></div>:
      pages.data&&pages.data.total===0&&currentSection&&!node.archivedAt?<div className="nq-cards-empty notebook-page-empty">
        <p>This Section has no Pages yet.</p>
        <button type="button" className="btn btn-primary notebook-empty-add-page" aria-label="Add Page to empty Section"
          onClick={()=>void createPage(currentSection.id)}><Icon name="edit" size={15}/> Add Page</button></div>:
      <div className="notebook-page-empty">{sections.status==='loading'||pages.status==='loading'?'Loading Notebook…':'Select a Page to view its content.'}</div>}
    </div>:null}
    {mode==='timeline'&&!unified?<div className="notebook-timeline notebook-v34-timeline" data-root-id={events.data?.rootId}>
      <div className="notebook-timeline-filters">
        {status.data?.version===4?<label className="kbw-notebook-archive-toggle"><input type="checkbox"
          checked={showArchivedEvents} onChange={e=>{setShowArchivedEvents(e.target.checked);setEventOffset(0);}}/>
          Archived Events</label>:null}
        <label>Type <select value={kind} onChange={e=>{setKind(e.target.value);setEventOffset(0);}}>
          <option value="">All types</option>{['journal','meeting','decision','milestone','other'].map(x=><option key={x} value={x}>{x}</option>)}</select></label>
        <label>Source <select value={source} onChange={e=>{setSource(e.target.value);setEventOffset(0);}}>
          <option value="">Entire L1 project</option>
          {(tree.data?.nodes??[]).filter(x=>isSameProject(tree.data,node.id,x.id)).map(x=>
            <option value={x.id} key={x.id}>{x.title} · L{x.depth}</option>)}
        </select></label>
        <label>From <input type="date" value={dateFrom} onChange={e=>{setDateFrom(e.target.value);setEventOffset(0);}}/></label>
        <label>To <input type="date" value={dateTo} onChange={e=>{setDateTo(e.target.value);setEventOffset(0);}}/></label>
      </div>
      <div className="notebook-v34-stream-layout">
        <div className="notebook-v34-stream-main">
          <div className="notebook-v34-stream-heading">
            {showArchivedEvents?'Archived Events':'Journal Timeline'}
            <span>{events.data?.total??0} entries · newest first</span></div>
          <ol className="notebook-event-list notebook-v34-stream">
            {(events.data?.items??[]).map((item,index)=>{
              const previous=events.data?.items[index-1];
              return <li key={item.key} data-event-id={item.eventId??undefined}
                data-page-id={item.pageId??undefined} className={(
                  (eventId&&item.eventId===eventId)||(focusedTimelinePage?.key===item.key))?'is-selected':''}>
                {(!previous||previous.date?.slice(0,7)!==item.date?.slice(0,7))?
                  <div className="notebook-v34-month">{item.date?.slice(0,7)??'Date missing'}</div>:null}
                <button type="button" onClick={()=>{
                  if(hasUnsavedDraft()){setError('Save or discard unsaved changes before switching Timeline entries.');return;}
                  setSelectedEvent(null);
                  if(item.pageId){
                    setFocusedTimelinePage(item);
                    navigate(nodePath(node.id,'notes')+'?view=timeline&page='+encodeURIComponent(item.pageId));
                  }else if(item.eventId){
                    setFocusedTimelinePage(null);
                    navigate(nodePath(node.id,'notes')+'?view=timeline&event='+encodeURIComponent(item.eventId));
                  }
                }}>
                  <time dateTime={item.date??undefined}>{item.date??'No date'}</time>
                  <div><strong>{item.title}</strong>
                    <span>{item.kind.toUpperCase()} · {item.sourcePath.map(x=>x.title).join(' / ')}</span></div>
                  <span>{item.linkedPageIds.length} Pages · {item.linkedTaskIds.length} Tasks
                    <Icon name="chevron-right" size={14}/></span>
                </button>
              </li>;
            })}
            {events.data&&events.data.total===0?<li className="notebook-event-empty">
              {showArchivedEvents?'No archived Events.':'No Journal Pages or Events yet. Use Quick Capture to record an update.'}</li>:null}
          </ol>
          {events.data&&events.data.total>40?<div className="notebook-pagination">
            <button type="button" disabled={eventOffset===0} onClick={()=>setEventOffset(n=>Math.max(0,n-40))}>Previous</button>
            <span>{eventOffset+1}–{Math.min(eventOffset+40,events.data.total)} / {events.data.total}</span>
            <button type="button" disabled={eventOffset+40>=events.data.total} onClick={()=>setEventOffset(n=>n+40)}>Next</button>
          </div>:null}
        </div>
        <aside className="notebook-v34-inspector" aria-label="Timeline detail">
          {eventId&&eventDetail.data?.archivedAt?
            <div className="notebook-v34-archived-notice" role="status">
              <strong>Archived Event / Milestone</strong>
              <p>{eventDetail.data.title} · {eventDetail.data.event_date}. Its ID, links and history are retained.</p>
              <button className="btn btn-primary" onClick={()=>void restoreEvent(eventDetail.data!)}>Restore Event</button>
              <button className="btn kbw-notebook-delete-danger"
                onClick={()=>void permanentlyDeleteEvent(eventDetail.data!)}>Delete Event Permanently…</button>
            </div>:
          eventId&&(eventDetail.data||selectedEvent)?<NotebookEventEditor key={eventId}
            event={eventDetail.data??selectedEvent!} tree={tree.data}
            onSaved={updated=>{setSelectedEvent(updated);invalidate('notebook-events:');
              invalidate('notebook-timeline:');invalidate('notebook-event:'+node.id+':'+eventId);}}
            onArchived={()=>{setSelectedEvent(null);setShowArchivedEvents(true);
              invalidate('notebook-events:');invalidate('notebook-timeline:');
              navigate(nodePath(node.id,'notes')+'?view=timeline');}}
            onDeleted={()=>{setSelectedEvent(null);navigate(nodePath(node.id,'notes')+'?view=timeline');
              invalidate('notebook-');}}
            onClose={()=>{setSelectedEvent(null);navigate(nodePath(node.id,'notes')+'?view=timeline');}}/>:
          focusedTimelinePage?.pageId?<div className="notebook-v34-page-detail">
            <div className="notebook-v34-inspector-header">Page Preview
              <button type="button" className="btn btn-icon" onClick={()=>setFocusedTimelinePage(null)}
                aria-label="Close Timeline Preview"><Icon name="close" size={15}/></button></div>
            <h3>{focusedTimelinePage.title}</h3>
            <label className="notebook-v34-date">Timeline Date
              <input type="date" aria-label="Timeline Date" value={focusedTimelinePage.date??''}
                onChange={e=>void changeTimelineDate(focusedTimelinePage,e.target.value)}/></label>
            <p className="muted">{focusedTimelinePage.kind.toUpperCase()} ·
              {focusedTimelinePage.sourcePath.map(x=>x.title).join(' / ')}</p>
            {focusedPageDetail.data?<div className="summary-html notebook-v34-readonly"
              dangerouslySetInnerHTML={{__html:safePreviewHtml(focusedPageDetail.data.html)}}/>:
              <div className="muted">Loading Page Preview…</div>}
            <button type="button" className="btn btn-primary" onClick={()=>
              navigate(pageUrl(focusedTimelinePage.pageOwnerId!,focusedTimelinePage.pageSectionId,
                focusedTimelinePage.pageId))}>Open &amp; Edit Page</button>
            <button type="button" className="btn kbw-notebook-delete-danger"
              onClick={()=>void permanentlyDelete('page',focusedTimelinePage.pageOwnerId!,
                focusedTimelinePage.pageId!,()=>{
                  setFocusedTimelinePage(null);
                  navigate(nodePath(node.id,'notes')+'?view=timeline');
                })}>Delete Page Permanently…</button>
            {focusedTimelinePage.eventId?<button type="button" className="btn" onClick={()=>{
              setFocusedTimelinePage(null);
              navigate(nodePath(node.id,'notes')+'?view=timeline&event='+focusedTimelinePage.eventId);
            }}>Event Details</button>:null}
          </div>:
          <div className="notebook-v34-inspector-empty">Select a Journal Page, Event or Milestone to view details.</div>}
        </aside>
      </div>
    </div>:null}
      </div>
    </div>
    {findOpen?<NoteSearch nodeId={node.id} onClose={()=>setFindOpen(false)}/>:null}
  </section>;
}
