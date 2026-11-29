import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '../icons';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
const commentsMarkdown=new MarkdownIt({html:false,linkify:false});
import { notifyDraftChange, registerEditor } from '../../lib/draftGuard';

export type Origin = 'mine' | 'external' | 'unknown';
export type SkillMetadata = { skill_id: string; origin: Origin; comments: string; revision: number; updated: string; author?:string; sourceOwner?:string; repository?:string };
type Module = 'skills' | 'prompts' | 'mcp' | 'agents';
type UsefulLink = { id: string; title: string; url: string; description: string; revision: number };
export async function studioRequest<T>(query: string, payload?: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/resources/v1' + (payload ? '' : '?' + query), payload
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }
    : { headers: { Accept: 'application/json' } });
  const result = await response.json() as { ok?: boolean; data?: T; code?: string };
  if (!response.ok || !result.ok) throw new Error(result.code || 'Resource service unavailable');
  return result.data as T;
}
export const originLabel = (value: Origin) => value === 'mine' ? 'My Skills' : value === 'external' ? 'External' : 'Unclassified';

export function SkillMetadataPanel({ skillId, onSaved }: { skillId: string; onSaved?: () => void }) {
  const [base,setBase] = useState<SkillMetadata|null>(null);
  const [draft,setDraft] = useState<SkillMetadata|null>(null);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const live = useRef({base,draft});
  live.current = {base,draft};
  const saving = useRef<Promise<boolean>|null>(null);
  const changed = useCallback(() => {
    const {base,draft} = live.current;
    return !!base && !!draft && (base.comments !== draft.comments || base.origin !== draft.origin);
  }, []);
  useEffect(() => {
    let active = true;
    setBase(null); setDraft(null); setError('');
    void studioRequest<Record<string,SkillMetadata>>('view=skill-studio-catalog').then(data => {
      if (!active) return;
      const item = data[skillId];
      if (!item) throw new Error('Skill metadata unavailable');
      setBase(item); setDraft(item);
    }).catch(e => { if (active) setError(String(e)); });
    return () => {active = false;};
  },[skillId]);
  const save = useCallback(async () => {
    if (saving.current) await saving.current;
    const {base,draft} = live.current;
    if (!base || !draft || !changed()) return true;
    setBusy(true); setError('');
    const task = (async () => {
      try {
        const result = await studioRequest<SkillMetadata>('',{ action:'skill-metadata-save',
          skillId, baseRevision:base.revision, origin:draft.origin, comments:draft.comments });
        const latest = live.current.draft;
        const next = latest ? {...latest,revision:result.revision,updated:result.updated} : result;
        live.current = {base:result,draft:next};
        setBase(result); setDraft(next); notifyDraftChange(); onSaved?.();
        return true;
      } catch(e) {setError(String(e)); return false;}
      finally { setBusy(false); }
    })();
    saving.current = task;
    const result = await task;
    saving.current = null;
    return result;
  },[skillId,changed,onSaved]);
  useEffect(() => registerEditor('skill-meta:'+skillId,{
    dirty:changed,save,discard:()=>{setDraft(live.current.base);notifyDraftChange();}
  }),[skillId,changed,save]);
  useEffect(() => {
    if (!changed() || busy || error) return;
    const timer = window.setTimeout(()=>void save(),1500);
    return ()=>window.clearTimeout(timer);
  },[base,draft,busy,error,save,changed]);
  return <section className="resources-panel skill-studio-metadata">
    <div className="resources-editor-head"><h3>My Comments &amp; Origin</h3>
      <span className="muted">{busy?'Saving…':changed()?'Unsaved':'Private metadata'}</span></div>
    {error && <p className="error-bar" role="alert">{error}</p>}
    {draft && <>
      <label>Origin <select value={draft.origin} onChange={e=>{setDraft({...draft,origin:e.target.value as Origin});notifyDraftChange();}}>
        {(['mine','external','unknown'] as Origin[]).map(o=><option value={o} key={o}>{originLabel(o)}</option>)}
      </select></label>
      <label>Personal Markdown notes
        <textarea rows={5} value={draft.comments} onChange={e=>{setDraft({...draft,comments:e.target.value});notifyDraftChange();}} placeholder="Usage tips, feedback, or improvement ideas…"/>
      </label>
      {draft.comments.trim()&&<details><summary>Markdown preview</summary><div className="skill-comment-preview" dangerouslySetInnerHTML={{__html:DOMPurify.sanitize(commentsMarkdown.render(draft.comments),{FORBID_TAGS:['img','svg','iframe','video','audio','style'],FORBID_ATTR:['href','src','srcset','style']})}}/></details>}
      <small className="muted">Stored locally, separate from Skill content and exports.</small>
      <button className="btn" disabled={busy||!changed()} onClick={()=>void save()}>Save comments &amp; origin</button>
    </>}
  </section>;
}

export function UsefulLinks({module,skillId=''}:{module:Module;skillId?:string}) {
  const [links,setLinks] = useState<UsefulLink[]>([]);
  const [edit,setEdit] = useState<UsefulLink|null>(null);
  const [open,setOpen] = useState(false);
  const [busy,setBusy] = useState(false);
  const [error,setError] = useState('');
  const load = useCallback(async ()=>{
    const data = await studioRequest<UsefulLink[]>('view=useful-links&module='+module+'&id='+encodeURIComponent(skillId));
    if(!Array.isArray(data))throw new Error('Invalid Useful Links response');
    setLinks(data);
  },[module,skillId]);
  useEffect(()=>{setEdit(null);setError('');void load().catch(e=>setError(String(e)));},[load]);
  const change = async (action:string,item:UsefulLink) => {
    setBusy(true);setError('');
    try {
      await studioRequest('',{action,module,skillId,id:item.id,baseRevision:item.revision,
        title:item.title,url:item.url,description:item.description});
      setEdit(null); await load();
    } catch(e) {setError(String(e));} finally {setBusy(false);}
  };
  return <section className="resources-panel skill-studio-links">
    <div className="resources-editor-head">
      <button className="btn" type="button" aria-expanded={open} onClick={()=>setOpen(!open)}><Icon name="chevron-right"/> Useful Links ({links.length})</button>
      <button className="btn" onClick={()=>{setOpen(true);setEdit({id:'',title:'',url:'',description:'',revision:0});}}><Icon name="plus"/> Add link</button>
    </div>
    {error&&<p className="error-bar" role="alert">{error}</p>}
    {open&&<>
      {links.map(link=><div key={link.id} className="skill-studio-link-row">
        <div><a href={link.url} target="_blank" rel="noopener noreferrer">{link.title}</a><p className="muted">{link.description || link.url}</p></div>
        <button className="btn" onClick={()=>setEdit(link)} aria-label={'Edit '+link.title}><Icon name="edit"/></button>
        <button className="btn" disabled={busy} onClick={()=>{if(window.confirm('Remove this saved link?'))void change('useful-link-delete',link);}} aria-label={'Delete '+link.title}>Delete</button>
      </div>)}
      {!links.length && <p className="muted">Save a useful external link without downloading or installing anything.</p>}
      {edit&&<form onSubmit={e=>{e.preventDefault();void change(edit.id?'useful-link-update':'useful-link-create',edit);}}>
        <label>Title<input required value={edit.title} onChange={e=>setEdit({...edit,title:e.target.value})}/></label>
        <label>URL<input required type="url" value={edit.url} onChange={e=>setEdit({...edit,url:e.target.value})}/></label>
        <label>Description<textarea rows={2} value={edit.description} onChange={e=>setEdit({...edit,description:e.target.value})}/></label>
        <div className="resources-actions"><button className="btn" type="button" onClick={()=>setEdit(null)}>Cancel</button><button className="btn btn-primary" disabled={busy}>Save link</button></div>
      </form>}
    </>}
  </section>;
}
