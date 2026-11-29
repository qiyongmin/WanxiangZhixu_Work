import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import { AppLink } from '../AppLink';
import { Icon } from '../icons';
import { navigate } from '../../lib/router';
import { PromptNotebook } from './PromptNotebook';
import { SkillMetadataPanel, UsefulLinks, originLabel, studioRequest, type SkillMetadata, type Origin } from './SkillStudioMetadata';
import { FileTree, SmartFileEditor } from './SkillFileWorkspace';
import { SkillDraftTree } from './SkillDraftTree';
import { ProjectSkillWorkspace } from './ProjectSkillWorkspace';
import { SkillUpstreamPanel } from './SkillUpstreamPanel';

type ResourceType = 'skill' | 'prompt' | 'mcp' | 'agent';
type View = 'skills' | 'prompts' | 'mcp' | 'agents' | 'discover' | 'studio' | 'deployments' | 'activity';
type CatalogStatus = 'all' | 'ready' | 'pending' | 'draft';
type Files = Record<string, string | { base64: string }>;
type Finding = { severity: string; rule: string; file: string };
type Resource = {
  id: string; type: ResourceType; name: string; description: string; category: string;
  visibility: string; tags: string[]; revision: number; updated: string;
  hasDraft?: boolean; latestReviewState?: string | null;
  latestVersionId?: string | null; latestVersionRisk?: string | null;
};
type Version = {
  id: string; resource_id: string; sequence: number; sha256: string; risk: string;
  review_state: string; created: string; files?: Files; findings?: Finding[];
  source?: Record<string, unknown>; label?:string; directories?:string[];
};
type Draft = { id: string; revision: number; files: Files; source: Record<string, unknown>; directories?:string[] };
type Detail = Resource & { versions: Version[]; draft: Draft | null };
type Imported = {
  type: ResourceType; files: Files; name: string; description: string;
  source: Record<string, unknown>; security: { risk: string; findings: Finding[] };
};
type Plan = {
  resourceId: string; versionId: string; agent: string; scope: string; target: string;
  existingHash: string | null; requestedHash: string; risk: string; conflict: boolean;
};
type Deployment = {
  id: string; agent: string; scope: string; target: string; version_id: string;
  resource_id: string; state: string; drifted: boolean; installed_hash: string; created: string;
};
type ProjectSkill = {
  id:string;name:string;description:string;status:string;
  layer:'local';source:'project-registry';
};
type ProjectSkillResponse = { skills:ProjectSkill[];localOnly:boolean;metadataOnly:boolean };
type CatalogSkill = {key:string;name:string;description:string;category:string;
  origin:'project'|'resource';project?:ProjectSkill;resource?:Resource};


async function request<T>(view: string, payload?: Record<string, unknown>): Promise<T> {
  const response = await fetch('/api/resources/v1' + (payload ? '' : '?view=' + encodeURIComponent(view)), payload
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...payload, action: view }) }
    : { headers: { Accept: 'application/json' } });
  let parsed: { ok?: boolean; data?: T; code?: string } = {};
  try { parsed = await response.json() as typeof parsed; } catch { /* Never interpret HTML errors as successful JSON. */ }
  if (!response.ok || !parsed.ok) throw new Error(parsed.code || 'resource_service_unavailable');
  return parsed.data as T;
}
async function readDetail(id: string): Promise<Detail> {
  const response = await fetch('/api/resources/v1?view=detail&id=' + encodeURIComponent(id));
  const parsed = await response.json() as { ok: boolean; data?: Detail; code?: string };
  if (!response.ok || !parsed.ok || !parsed.data) throw new Error(parsed.code || 'Resource unavailable');
  return parsed.data;
}
async function readVersion(id: string): Promise<Version> {
  const response = await fetch('/api/resources/v1?view=version&id=' + encodeURIComponent(id));
  const parsed = await response.json() as { ok: boolean; data?: Version; code?: string };
  if (!response.ok || !parsed.ok || !parsed.data) throw new Error(parsed.code || 'Version unavailable');
  return parsed.data;
}
async function exportZip(versionId: string, standard=false) {
  const response = await fetch('/api/resources/v1/export?versionId=' + encodeURIComponent(versionId) + (standard?'&format=standard':''));
  if (!response.ok) throw new Error('Export unavailable (HTTP ' + response.status + ')');
  const url = URL.createObjectURL(await response.blob());
  try {
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = response.headers.get('Content-Disposition')?.match(/filename="([^"]+)"/)?.[1] || 'resource-' + versionId.slice(0, 12) + '.zip';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } finally { window.setTimeout(() => URL.revokeObjectURL(url), 1000); }
}
const VIEWS: Array<{ id: View; title: string }> = [
  { id: 'skills', title: 'Skills' },
  { id: 'prompts', title: 'Prompts' },
  { id: 'mcp', title: 'MCP' },
  { id: 'agents', title: 'Agents' },
];
const TYPES: Array<{ type: ResourceType | 'all'; label: string }> = [
  { type: 'all', label: 'All resources' }, { type: 'skill', label: 'Skills' },
  { type: 'mcp', label: 'MCP' }, { type: 'agent', label: 'Agents' },
];
const TYPE_LABEL: Record<ResourceType, string> = {
  skill: 'Skill', prompt: 'Prompt', mcp: 'MCP Configuration', agent: 'Agent Definition',
};
const ORDER = ['Engineering', 'Productivity', 'Tooling & Misc', 'Experimental / In Progress'];
const ordered = (values: string[]) => values.sort((a, b) => {
  const i = ORDER.indexOf(a); const j = ORDER.indexOf(b);
  return (i < 0 ? 99 : i) - (j < 0 ? 99 : j) || a.localeCompare(b);
});
const filesOf = (files?: Files) => files ? Object.keys(files).sort() : [];
const asText = (value: string | { base64: string } | undefined) =>
  typeof value === 'string' ? value : value ? '[Binary attachment · original bytes preserved]' : '';
const fmt = (timestamp: string) => timestamp ? new Date(timestamp).toLocaleDateString() : '';
const stamp = (files: Files, license: string) => JSON.stringify([files, license]);
function statusOf(item: Resource): Exclude<CatalogStatus, 'all'> {
  if (item.hasDraft || (item.hasDraft === undefined && item.tags.includes('in-progress'))) return 'draft';
  if (item.latestReviewState === 'approved') return 'ready';
  if (item.latestReviewState === 'pending' || item.tags.includes('mattpocock')) return 'pending';
  return 'draft';
}
function statusLabel(item: Resource) {
  const status = statusOf(item);
  return status === 'ready' ? 'Approved' : status === 'pending' ? 'Needs approval' : 'Draft';
}
async function approve(versionId: string) {
  return request<Version>('review', {
    versionId, actor: 'local-user', decision: 'approve',
    confirmation: 'I reviewed this exact version', evidence: 'Approved directly in local AI Resources library',
  });
}
function Source({ source }: { source?: Record<string, unknown> }) {
  if (!source) return null;
  const url = typeof source.url === 'string' &&
    /^https:\/\/(github\.com|gitlab\.com)\/[a-zA-Z0-9._/-]+$/.test(source.url) ? source.url : null;
  const label = typeof source.repository === 'string' ? source.repository : 'Local source';
  const ref = typeof source.ref === 'string' ? source.ref.slice(0, 12) : '';
  const license = typeof source.license === 'string' ? source.license : '';
  return <div className="resources-source">
    <span className="resources-source-head"><Icon name="link" /> Source &amp; provenance</span>
    <span>{url ? <a href={url} target="_blank" rel="noopener noreferrer">{label}</a> : label}
      {ref && <> <span className="resources-separator">/</span> <code>{ref}</code></>}
      {license && <> <span className="resources-separator">/</span> {license}</>}
    </span>
  </div>;
}
function Findings({ findings, risk }: { findings: Finding[]; risk?: string }) {
  return <details className="resources-checks">
    <summary><Icon name="shield-check" /> Static checks · {findings.length} finding{findings.length === 1 ? '' : 's'}
      {risk === 'high' && <span className="resources-risk">Script / elevated risk</span>}</summary>
    <div className="resources-findings">
      {findings.length === 0 ? <p>No flagged patterns. This is not a guarantee that imported instructions or code are safe.</p>
        : <ul>{findings.map((finding, index) => <li key={index}>
          <strong>{finding.severity}</strong> · {finding.rule} <code>{finding.file}</code></li>)}</ul>}
      <small>Approval only updates local library status. Nothing is executed or installed automatically.</small>
    </div>
  </details>;
}

export function ResourcesHub({ tab, id }: { tab: View; id?: string }) {
  const [items, setItems] = useState<Resource[]>([]);
  const [projectSkills, setProjectSkills] = useState<ProjectSkill[]>([]);
  const [projectSelected, setProjectSelected] = useState<string|null>(null);
  useEffect(()=>{if(tab!=='skills'||id)setProjectSelected(null);},[tab,id]);
  const [selected, setSelected] = useState<Detail | null>(null);
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState<CatalogStatus>(() => {
    const value = typeof window === 'undefined' ? '' : new URLSearchParams(window.location.search).get('status');
    return value === 'pending' || value === 'ready' || value === 'draft' ? value : 'all';
  });
  const [category, setCategory] = useState('all');
  const [origin, setOrigin] = useState<Origin|'all'>('all');
  const [metadata, setMetadata] = useState<Record<string,SkillMetadata>>({});
  const [libraryLayout,setLibraryLayout] = useState<'cards'|'list'>('cards');
  const [externalGrouping,setExternalGrouping] = useState<'author'|'category'>('author');
  const [expanded,setExpanded] = useState<Record<string,boolean>>({});
  const [filtersOpen,setFiltersOpen] = useState(false);
  const trashDialog=useRef<HTMLDialogElement>(null);
  const trashTrigger=useRef<HTMLButtonElement>(null);
  const [trashOpen,setTrashOpen] = useState(false);
  useEffect(()=>{
    const dialog=trashDialog.current;
    if(trashOpen&&dialog&&!dialog.open)dialog.showModal();
    else if(!trashOpen&&dialog?.open)dialog.close();
  },[trashOpen]);
  const [trash,setTrash] = useState<{id:string;name:string;revision:number;deleted_at:string;state?:string}[]>([]);
  type InstallReceipt={id:string;agent:string;scope:string;target:string;installed_hash:string};
  type DeletePlan={skillId:string;name:string;revision:number;installations:InstallReceipt[]};
  const [deletePlan,setDeletePlan]=useState<DeletePlan|null>(null);
  const [uninstallIds,setUninstallIds]=useState<string[]>([]);
  const reloadTrash = useCallback(async()=>setTrash(await studioRequest('view=skill-trash')),[]);
  const finishDelete=async(plan:DeletePlan,uninstall:string[])=>{
    for(const receipt of plan.installations.filter(r=>uninstall.includes(r.id))){
      await studioRequest('',{action:'deployment-uninstall',deploymentId:receipt.id,expectedHash:receipt.installed_hash,confirmation:'Uninstall this exact Skill'});
    }
    const latest=await studioRequest<DeletePlan>('view=skill-trash-preview&id='+encodeURIComponent(plan.skillId));
    if(latest.revision!==plan.revision||latest.installations.some(r=>!plan.installations.some(old=>old.id===r.id)))throw new Error('Deletion plan changed; review again.');
    await studioRequest('',{action:'skill-trash',skillId:plan.skillId,baseRevision:latest.revision,confirmation:latest.installations.length?'Keep installed copies':''});
    setDeletePlan(null);setNotice(plan.name+' moved to Recycle Bin. Restore it from Recycle Bin.');
    if(trashOpen)await reloadTrash();
  };
  const deleteSkill = (item:Resource) => void run(async()=>{
    const plan=await studioRequest<DeletePlan>('view=skill-trash-preview&id='+encodeURIComponent(item.id));
    if(plan.installations.length){setDeletePlan(plan);setUninstallIds([]);return;}
    await finishDelete(plan,[]);
  });
  const deleteProject=(skill:ProjectSkill)=>void run(async()=>{
    const plan=await studioRequest<{canTrash:boolean;reasons:string[];activeHash:string}>('view=skill-trash-preview&id='+encodeURIComponent('project:'+skill.id));
    if(!plan.canTrash)throw new Error(plan.reasons.join(' · ')||'Project Skill is protected.');
    if(!window.confirm('Move the original Project Skill '+skill.name+' to Recycle Bin? Known project dependencies were checked. Other external Agent dependencies cannot be verified.'))return;
    await studioRequest('',{action:'project-skill-trash',skillId:skill.id,activeHash:plan.activeHash,confirmation:'Move this Project Skill to Recycle Bin'});
    setNotice(skill.name+' moved to Recycle Bin.');
    if(trashOpen)await reloadTrash();
  });
  const restoreTrash=(item:typeof trash[number])=>void run(async()=>{
    const project=item.id.startsWith('project:');
    await studioRequest('',{action:project?'project-skill-trash-restore':'skill-trash-restore',skillId:project?item.id.slice(8):item.id,baseRevision:item.revision});
    await reloadTrash();setNotice(item.name+' restored.');
  });
  const purgeTrash=(item:typeof trash[number])=>void run(async()=>{
    const confirmation=window.prompt('Permanently remove this Skill from the library and Recycle Bin? Independent backups and shared immutable objects are retained. Type the exact Skill name: '+item.name);
    if(confirmation===null)return;
    const project=item.id.startsWith('project:');
    await studioRequest('',{action:project?'project-skill-purge':'skill-purge',skillId:project?item.id.slice(8):item.id,baseRevision:item.revision,confirmation});
    await reloadTrash();setNotice(item.name+' permanently removed from library.');
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(v => v + 1), []);
  const run = useCallback(async (operation: () => Promise<unknown>) => {
    setError(''); setNotice(''); setBusy(true);
    try { await operation(); refresh(); } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Operation failed');
    } finally { setBusy(false); }
  }, [refresh]);
  useEffect(() => {
    let active = true;
    void Promise.all([request<Resource[]>('list'), request<ProjectSkillResponse>('project-skills')])
      .then(([library, project]) => { if (active) { setItems(library); setProjectSkills(project.skills || []); } })
      .catch(cause => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [revision]);
  useEffect(() => {
    if (!id) { setSelected(null); return; }
    let active = true;
    void readDetail(id).then(found => { if (active) setSelected(found); })
      .catch(cause => { if (active) setError(String(cause)); });
    return () => { active = false; };
  }, [id, revision]);
  const loadMetadata = useCallback(() => { void studioRequest<Record<string,SkillMetadata>>('view=skill-studio-catalog').then(data=>{if(data&&typeof data==='object'&&!Array.isArray(data))setMetadata(data);else throw new Error('Invalid Skill metadata response');}).catch(cause=>setError(String(cause))); },[]);
  useEffect(loadMetadata,[loadMetadata,revision]);
  const skillItems = useMemo(() => items.filter(item => item.type === 'skill'), [items]);
  const catalog = useMemo<CatalogSkill[]>(() => [
    ...projectSkills.map(item => ({ key:'project:'+item.id,origin:'project' as const,
      name:item.name,description:item.description,category:'Project Skills',project:item })),
    ...skillItems.map(item => ({ key:'resource:'+item.id,origin:'resource' as const,
      name:item.name,description:item.description,category:item.category||'Uncategorized',resource:item })),
  ],[projectSkills,skillItems]);
  const categories = useMemo(() => ordered([...new Set(catalog.map(i => i.category))]), [catalog]);
  const filtered = useMemo(() => catalog.filter(item =>
    (item.origin === 'project' ? status === 'all' :
      status === 'all' || (item.resource && statusOf(item.resource) === status)) &&
    (category === 'all' || item.category === category) &&
    (origin === 'all' || (metadata[item.project ? 'project:'+item.project.id : item.resource!.id]?.origin || 'unknown') === origin) &&
    [item.name,item.description,item.category,...(['comments','author','sourceOwner','repository'] as const).map(field=>metadata[item.project ? 'project:'+item.project.id : item.resource!.id]?.[field]||''),...(item.resource?.tags||[])].join(' ')
      .toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())
  ), [catalog,status,category,query,metadata,origin]);
  const metaFor=(entry:CatalogSkill)=>metadata[entry.project?'project:'+entry.project.id:entry.resource!.id];
  const originFor=(entry:CatalogSkill)=>metaFor(entry)?.origin||'unknown';
  const authorFor=(entry:CatalogSkill)=>metaFor(entry)?.author||metaFor(entry)?.sourceOwner||'Unknown author / source';
  const origins:Origin[]=['mine','external','unknown'];
  const filtering=!!query.trim()||status!=='all'||category!=='all'||origin!=='all';
  const sections=origins.map(key=>({key,label:key==='mine'?'My Skills':key==='external'?'External Skills':'Unclassified Skills',
    total:catalog.filter(i=>originFor(i)===key).length,
    entries:filtered.filter(i=>originFor(i)===key).sort((a,b)=>a.name.localeCompare(b.name))}));
  const externalGroups=(entries:CatalogSkill[])=>{
    const groupBy=(entry:CatalogSkill)=>externalGrouping==='author'?authorFor(entry):entry.category;
    return [...new Set(entries.map(groupBy))].sort((a,b)=>a.startsWith('Unknown author')?1:b.startsWith('Unknown author')?-1:a.localeCompare(b)).map(name=>({name,entries:entries.filter(e=>groupBy(e)===name)}));
  };
  const draftCount=skillItems.filter(i=>statusOf(i)==='draft').length;
  const ready=skillItems.filter(i=>statusOf(i)==='ready').length;
  const isExpanded=(key:string,initial:boolean)=>expanded[key]??(filtering||initial);
  const toggle=(key:string,initial:boolean)=>setExpanded(old=>({...old,[key]:!isExpanded(key,initial)}));
  const selectFilter=(value:Origin|'all')=>{setOrigin(value);setExpanded({});};
  const cards=(entries:CatalogSkill[])=><div className={"resources-cards"+(libraryLayout==="list"?" skill-list-layout":"")}>{entries.map(entry=>entry.project
    ? <ProjectSkillCard key={entry.key} skill={entry.project} open={setProjectSelected} onDelete={()=>deleteProject(entry.project!)} origin={originFor(entry)} busy={busy}/>
    : entry.resource&&<ResourceCard key={entry.key} item={entry.resource} origin={originFor(entry)} author={originFor(entry)==='external'?authorFor(entry):undefined} onDelete={()=>deleteSkill(entry.resource!)} busy={busy}/>)}</div>;
  const go = (next: View) => navigate('/resources/' + next);

  return <section className="page resources" aria-labelledby="resources-title">
    <div className="resources-top">
      <div className="resources-heading">
        <h1 id="resources-title">AI Resources<span className="resources-heading-dot">.</span></h1>
        <p className="muted resources-subtitle">Personal library · Skills stay local</p>
      </div>
      <div className="resources-top-actions">
        <button className="btn skill-icon-button" type="button" title="Discover and import Skills" aria-label="Discover" onClick={()=>go('discover')}><Icon name="compass"/></button>
        {tab==='skills'&&<button className="btn skill-icon-button" type="button" title="Installations" aria-label="Installations" onClick={()=>go('deployments')}><Icon name="download"/></button>}
      </div>
    </div>
    <nav className="resources-tabs skill-module-tabs" aria-label="AI Resources sections">
      {VIEWS.map(view => <AppLink key={view.id}
        to={'/resources/' + view.id}
        className={tab === view.id ? 'resources-tab is-active' : 'resources-tab'}><Icon name={view.id==='skills'?'blocks':view.id==='prompts'?'file-text':view.id==='mcp'?'plug':'bot'}/>{view.title}</AppLink>)}
    </nav>
    {error && <div className="error-bar" role="alert">{error} <button type="button" onClick={() => setError('')}>Dismiss</button></div>}
    {notice && <p className="resources-notice" role="status">{notice}</p>}
    {tab === 'skills' && id && selected && selected.id === id &&
      (selected.type === 'prompt' ? <PromptNotebook id={id}/> :
        selected.type === 'skill' ? <ResourceDetails item={selected} busy={busy} run={run} onNotice={setNotice} /> :
        <KindWorkspace type={selected.type === 'mcp' ? 'mcp' : 'agent'} items={items}
          selected={selected} busy={busy} run={run} onNotice={setNotice} />)}
    {tab === 'skills' && id && (!selected || selected.id !== id) && <p className="muted">Loading resource...</p>}
    {tab === 'skills' && !id && projectSelected && <>
      <ProjectSkillWorkspace key={projectSelected} skillId={projectSelected} back={()=>{setProjectSelected(null);refresh();}}/>
      <SkillMetadataPanel key={'meta:'+projectSelected} skillId={'project:'+projectSelected} onSaved={loadMetadata}/>
      <UsefulLinks module="skills" skillId={'project:'+projectSelected}/>
    </>}
    {tab === 'skills' && !id && !projectSelected && <div className="resources-library skill-library-v31">
      <div className="skill-library-toolbar">
        <h2>Skills</h2>
        <label className="resources-search"><Icon name="search"/><input type="search" value={query} onChange={e=>{setQuery(e.target.value);setExpanded({});}} placeholder="Search skills, authors, tags..." aria-label="Search resources"/>{query&&<button type="button" aria-label="Clear search" onClick={()=>{setQuery('');setExpanded({});}}>×</button>}</label>
        <div className="skill-toolbar-actions">
          <button className="btn btn-primary skill-new" aria-label="New Skill" title="New Skill" onClick={()=>go('studio')}><Icon name="plus"/><span>New Skill</span></button>
          <button className="btn skill-icon-button" title="Filters" aria-label="Filters" aria-expanded={filtersOpen} onClick={()=>setFiltersOpen(!filtersOpen)}><Icon name="settings"/>{(status!=='all'||category!=='all')&&<i className="skill-filter-dot"/>}</button>
          <button className="btn skill-icon-button" aria-label={libraryLayout==='cards'?'Switch to list view':'Switch to card view'} title={libraryLayout==='cards'?'List view':'Card view'} onClick={()=>setLibraryLayout(libraryLayout==='cards'?'list':'cards')}><Icon name={libraryLayout==='cards'?'list':'layout'}/></button>
          <button ref={trashTrigger} className="btn skill-icon-button" title="Recycle Bin" aria-label="Recycle Bin" aria-expanded={trashOpen} onClick={()=>{setTrashOpen(true);void reloadTrash().catch(e=>setError(String(e)));}}><Icon name="trash"/></button>
        </div>
      </div>
      <dialog ref={trashDialog} className="skill-trash-drawer" aria-label="Recycle Bin" onClose={()=>{setTrashOpen(false);trashTrigger.current?.focus();}} onClick={e=>{if(e.target===e.currentTarget){const r=e.currentTarget.getBoundingClientRect();if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)setTrashOpen(false);}}}>
        <div className="skill-drawer-head"><div><h2>Recycle Bin</h2><p className="muted">{trash.length} removed Skills</p></div><button className="btn skill-icon-button" title="Close" aria-label="Close Recycle Bin" onClick={()=>setTrashOpen(false)}><Icon name="close"/></button></div>
        {error&&<p role="alert" className="error-bar">{error}</p>}
        {!trash.length&&<p className="muted">No deleted library Skills.</p>}
        {trash.map(item=><div key={item.id} className="skill-trash-item"><strong>{item.name}</strong><p className="muted">{item.id.startsWith('project:')?'Project Skill':'Library Skill'} · {fmt(item.deleted_at)} {item.state||''}</p><div className="resources-actions"><button className="btn" disabled={busy||item.state==='conflict'||item.state==='purging'} onClick={()=>restoreTrash(item)}>Restore</button><button className="btn" disabled={busy||item.state==='conflict'} onClick={()=>purgeTrash(item)}>Permanently remove</button></div></div>)}
      </dialog>
      {deletePlan&&<section className="resources-panel"><h3>Delete {deletePlan.name}</h3><p className="muted">Select installed copies to uninstall. Unselected copies remain. Only exact, unchanged installation receipts can be removed.</p>{deletePlan.installations.map(r=><label key={r.id} className="skill-studio-link-row"><input type="checkbox" checked={uninstallIds.includes(r.id)} onChange={e=>setUninstallIds(old=>e.target.checked?[...old,r.id]:old.filter(x=>x!==r.id))}/><div><strong>{r.agent} · {r.scope}</strong><p>{r.target}</p></div></label>)}<div className="resources-actions"><button className="btn" onClick={()=>setDeletePlan(null)}>Cancel</button><button className="btn btn-primary" disabled={busy} onClick={()=>void run(()=>finishDelete(deletePlan,uninstallIds)).finally(()=>setDeletePlan(null))}>Move to Recycle Bin</button></div></section>}
      <div className="skill-overview-strip" aria-label="Skills overview">
        <button type="button" aria-pressed={origin==='mine'} onClick={()=>selectFilter(origin==='mine'?'all':'mine')}><strong>{sections[0]?.total}</strong><span>My Skills</span></button>
        <button type="button" aria-pressed={origin==='external'} onClick={()=>selectFilter(origin==='external'?'all':'external')}><strong>{sections[1]?.total}</strong><span>External</span></button>
        <button type="button" aria-pressed={status==='draft'} onClick={()=>{setStatus(status==='draft'?'all':'draft');setOrigin('all');setExpanded({});}}><strong>{draftCount}</strong><span>Drafts</span></button>
        <button type="button" aria-pressed={status==='ready'} onClick={()=>{setStatus(status==='ready'?'all':'ready');setOrigin('all');setExpanded({});}}><strong>{ready}</strong><span>Approved</span></button>
      </div>
      {filtersOpen&&<div className="skill-advanced-filters">
        <label>Origin<select value={origin} aria-label="Skill origin" onChange={e=>selectFilter(e.target.value as Origin|'all')}><option value="all">All Skills</option><option value="mine">My Skills</option><option value="external">External</option><option value="unknown">Unclassified</option></select></label>
        <label>Status<select value={status} aria-label="Approval filter" onChange={e=>{setStatus(e.target.value as CatalogStatus);setExpanded({});}}><option value="all">Everything</option><option value="ready">Approved</option><option value="pending">Needs approval</option><option value="draft">Drafts</option></select></label>
        <label>Category<select value={category} aria-label="Resource category" onChange={e=>{setCategory(e.target.value);setExpanded({});}}><option value="all">All categories</option>{categories.map(name=><option key={name}>{name}</option>)}</select></label>
      </div>}
      <div className="skill-library-summary"><span><strong>{filtered.length}</strong> {filtering?'matching':'local'} Skills</span>{filtering&&<button type="button" className="skill-text-button" onClick={()=>{setStatus('all');setCategory('all');setQuery('');setOrigin('all');setExpanded({});}}>Clear filters</button>}<span className="skill-local-note"><Icon name="shield-check"/> Skills stay local</span></div>
      {filtered.length === 0 && <div className="resources-empty">
        <Icon name="folder" /><h2>{catalog.length === 0 ? 'Your Skills library is ready' : 'No matching Skills'}</h2>
        <p className="muted">Try another filter or import a Skill.</p>
        <button type="button" className="btn btn-primary" onClick={() => catalog.length ? (setStatus('all'), setCategory('all'), setQuery(''), setOrigin('all')) : go('discover')}>
          {catalog.length ? 'Reset filters' : 'Discover Skills'}
        </button>
      </div>}
      {sections.filter(section=>section.entries.length>0||(section.key==='mine'&&!filtering)).map(section=>{
        const open=isExpanded(section.key,section.key==='mine');
        return <section className={'skill-origin-section is-'+section.key} key={section.key} aria-label={section.label}>
          <div className="skill-section-head">
            <button type="button" className="skill-section-toggle" aria-expanded={open} onClick={()=>toggle(section.key,section.key==='mine')}><Icon name={open?'chevron-down':'chevron-right'}/><Icon name={section.key==='mine'?'star':section.key==='external'?'layers':'folder'}/><span className="skill-section-name">{section.label}</span><span className="skill-count">{section.entries.length}</span></button>
            {section.key==='external'&&<label className="skill-grouping"><span>Group by</span><select aria-label="Group external skills by" value={externalGrouping} onChange={e=>{setExternalGrouping(e.target.value as 'author'|'category');setExpanded(old=>({...old,external:true}));}}><option value="author">Author / source</option><option value="category">Category</option></select></label>}
          </div>
          {open&&(section.key==='external'?<div className="skill-external-groups">{externalGroups(section.entries).map(group=>{
            const key='external:'+externalGrouping+':'+group.name,groupOpen=isExpanded(key,false);
            return <section key={key} className="skill-external-group"><button className="skill-group-toggle" type="button" aria-expanded={groupOpen} onClick={()=>toggle(key,false)}><Icon name={groupOpen?'chevron-down':'chevron-right'}/><span>{group.name}</span><span className="skill-count">{group.entries.length}</span></button>{groupOpen&&cards(group.entries)}</section>;
          })}</div>:section.entries.length?cards(section.entries):<p className="skill-empty-own muted">Create a Skill or mark an existing one as My Skill to keep it here.</p>)}
        </section>;
      })}
    </div>}
    {tab === 'skills' && id && selected?.type==='skill' && selected.id===id && <>
      <SkillMetadataPanel key={id} skillId={id} onSaved={loadMetadata}/><UsefulLinks module="skills" skillId={id}/>
    </>}
    {tab === 'prompts' && <PromptNotebook id={id} />}
    {(['skills','prompts','mcp','agents'] as const).map(module => tab===module&&(module!=='skills'||(!id&&!projectSelected)) ? <UsefulLinks key={module} module={module}/> : null)}
    {tab === 'mcp' && <KindWorkspace type="mcp" items={items} selected={selected?.type === 'mcp' ? selected : null}
      busy={busy} run={run} onNotice={setNotice}/>}
    {tab === 'agents' && <KindWorkspace type="agent" items={items} selected={selected?.type === 'agent' ? selected : null}
      busy={busy} run={run} onNotice={setNotice}/>}
    {tab === 'studio' && <Studio busy={busy} run={run} onCreated={item => navigate(item.type === 'prompt' ? '/resources/prompts/' + item.id : '/resources/' + item.id)} />}
    {tab === 'discover' && <Discover busy={busy} run={run} onImported={item => navigate('/resources/' + item.id)} />}
    {tab === 'deployments' && <Deployments busy={busy} run={run} revision={revision} />}
    {tab === 'activity' && <div className="resources-panel"><p>Activity logs moved to Agent Access.</p>
      <AppLink className="btn" to="/agent/access?tab=activities">Open Agent Activities</AppLink></div>}
  </section>;
}

function ResourceCard({item,busy,origin,author,onDelete}:{item:Resource;busy:boolean;origin:Origin;author?:string;onDelete:()=>void}){
  const destination='/resources/'+item.id;
  const status=statusOf(item);
  return <article className={'resources-card skill-glass-card is-'+origin}>
    <div className="skill-card-name-row"><span className="skill-card-glyph"><Icon name="blocks"/></span><AppLink to={destination} className="resources-card-title">{item.name}</AppLink></div>
    <p className="resources-card-description" title={item.description}>{item.description||'A reusable Skill for your AI workflows.'}</p>
    <div className="resources-card-tags"><span>{item.category||'Uncategorized'}</span><span className={'skill-status is-'+status}>{statusLabel(item)}</span>{author&&<span title={author}>{author}</span>}{item.latestVersionRisk==='high'&&<span className="is-risk">Scripts</span>}</div>
    <div className="skill-card-footer"><span>{item.updated?'Updated '+fmt(item.updated):originLabel(origin)}</span><button type="button" className="skill-delete-icon" title="Move to Recycle Bin" aria-label={'Delete '+item.name} disabled={busy} onClick={onDelete}><Icon name="trash"/></button></div>
  </article>;
}
function ProjectSkillCard({skill,open,origin,onDelete,busy}:{skill:ProjectSkill;open:(id:string)=>void;origin:Origin;onDelete:()=>void;busy:boolean}){
  return <article className={'resources-card resources-project-card skill-glass-card is-'+origin}>
    <div className="skill-card-name-row"><span className="skill-card-glyph"><Icon name="blocks"/></span><button type="button" className="resources-card-title resources-project-name" onClick={()=>open(skill.id)}>{skill.name}</button></div>
    <p className="resources-card-description" title={skill.description}>{skill.description}</p>
    <div className="resources-card-tags"><span>Project Skill</span><span>Local only</span><span>{skill.status}</span></div>
    <div className="skill-card-footer"><span>{originLabel(origin)}</span><button type="button" className="skill-delete-icon" title="Move to Recycle Bin" aria-label={'Delete '+skill.name} disabled={busy} onClick={onDelete}><Icon name="trash"/></button></div>
  </article>;
}

function KindWorkspace({ type, items, selected, busy, run, onNotice }: {
  type: 'mcp'|'agent';items:Resource[];selected:Detail|null;busy:boolean;
  run:(action:()=>Promise<unknown>)=>Promise<void>;onNotice:(value:string)=>void;
}) {
  const [search,setSearch]=useState('');
  const [showNew,setShowNew]=useState(false);
  const [name,setName]=useState('');
  const [description,setDescription]=useState('');
  const [transport,setTransport]=useState<'stdio'|'http'>('stdio');
  const [connection,setConnection]=useState('');
  const [tools,setTools]=useState('');
  const [role,setRole]=useState('');
  const [instructions,setInstructions]=useState('');
  const [secretRefs,setSecretRefs]=useState('');
  const list=items.filter(item=>item.type===type &&
    [item.name,item.description,item.category,...item.tags].join(' ').toLowerCase().includes(search.toLowerCase()));
  const isMcp=type==='mcp';
  const label=isMcp?'MCP Servers':'Agent Definitions';
  const title=isMcp?'MCP Connection Library':'Agent Definition Library';
  const path='/resources/'+(isMcp?'mcp':'agents');
  const resource=selected?.type===type?selected:null;
  const names=(value:string)=>[...new Set(value.split(',').map(v=>v.trim()).filter(Boolean))].slice(0,20);
  const create=async()=>{
    const toolNames=names(tools);
    const file=isMcp?{
      'config.json':JSON.stringify({
        schemaVersion:1,transport,
        ...(transport==='stdio'?{command:connection.trim(),args:[]}:{url:connection.trim()}),
        tools:toolNames,secretRefs:names(secretRefs),
        enabled:false
      },null,2)
    }:{
      'AGENT.md':[
        '# '+name.trim(),'','## Role',role.trim()||'General assistant','','## Available tools (declared, not granted)',
        toolNames.length?toolNames.map(tool=>'- '+tool).join('\n'):'- None declared',
        '','## Instructions',instructions.trim()||'Describe the agent responsibilities.',''
      ].join('\n')
    };
    const resource=await request<Detail>('create-draft',{
      type,name:name.trim(),description,category:isMcp?'Connections':'Agent Profiles',
      tags:isMcp?['transport:'+transport]:['role:'+(role.trim()||'general')],
      files:file,source:{type:'local',license:''},
    });
    setShowNew(false);setName('');setDescription('');setTools('');setRole('');
    setConnection('');setInstructions('');setSecretRefs('');
    navigate(path+'/'+resource.id);
  };
  const acceptableConnection=transport==='stdio'?
    Boolean(connection.trim()) : /^https:\/\/[a-z0-9.-]+(?:\/|$)/i.test(connection.trim());
  return <div className="resources-kind">
    <div className="resources-kind-head">
      <div><p className="resources-eyebrow">{isMcp?'TOOL CONNECTIONS':'AGENT PROFILES'}</p>
        <h2>{title}</h2>
        <p className="muted">{isMcp
          ? 'Save server definitions, transports, declared tools and secret reference names. No connections are launched here.'
          : 'Describe reusable Agent roles, tools and instructions. A definition does not grant permissions or launch an Agent.'}
        </p></div>
      <button type="button" className="btn btn-primary" onClick={()=>{
        if(resource)navigate(path);
        setShowNew(v=>!v);
      }}><Icon name="plus"/> New {isMcp?'MCP':'Agent'}</button>
    </div>
    <div className="resources-mini-overview">
      <span><strong>{items.filter(item=>item.type===type).length}</strong> {label}</span>
      <span><strong>{items.filter(item=>item.type===type && item.hasDraft).length}</strong> Drafts</span>
      <span>Local Registry · No auto-execution</span>
    </div>
    {showNew && <div className="resources-kind-create">
      <h3>{isMcp?'Create an MCP configuration':'Create an Agent definition'}</h3>
      <div className="resources-form-grid">
        <label>Name<input aria-label={isMcp?'MCP name':'Agent name'} value={name} maxLength={120}
          onChange={event=>setName(event.target.value)} placeholder={isMcp?'e.g. knowledge-search':'e.g. Architecture Reviewer'}/></label>
        <label>Short description<input value={description} maxLength={1500}
          onChange={event=>setDescription(event.target.value)} placeholder="Where and when should this be used?"/></label>
        {isMcp ? <>
          <label>Transport<select aria-label="MCP transport" value={transport}
            onChange={event=>{setTransport(event.target.value as 'stdio'|'http');setConnection('');}}>
            <option value="stdio">Local stdio process</option><option value="http">Remote HTTP endpoint (HTTPS)</option>
          </select></label>
          <label>{transport==='stdio'?'Command (saved only)':'HTTPS Endpoint'}
            <input aria-label="MCP connection" value={connection}
              onChange={event=>setConnection(event.target.value)}
              placeholder={transport==='stdio'?'e.g. npx -y @example/server':'https://mcp.example.com/mcp'}/>
          </label>
          <label className="resources-wide">Secret reference names (not secret values)
            <input aria-label="MCP secret references" value={secretRefs}
              onChange={event=>setSecretRefs(event.target.value)} placeholder="GITHUB_TOKEN, PROVIDER_API_KEY"/>
          </label>
        </> : <>
          <label className="resources-wide">Agent role
            <input aria-label="Agent role" value={role} onChange={event=>setRole(event.target.value)}
              placeholder="e.g. Security-focused code reviewer"/>
          </label>
          <label className="resources-wide">Instructions (Markdown)
            <textarea aria-label="Agent instructions" rows={7} value={instructions}
              onChange={event=>setInstructions(event.target.value)}
              placeholder="Responsibilities, boundaries, expected output..."/>
          </label>
        </>}
        <label className="resources-wide">Declared tools (comma-separated)
          <input aria-label="Declared tools" value={tools} onChange={event=>setTools(event.target.value)}
            placeholder="search, read_files, knowledge_lookup"/>
        </label>
      </div>
      <p className="muted">{isMcp
        ? 'Only references and configuration are saved. Never paste actual API keys or passwords.'
        : 'These tools are descriptive metadata, not runtime permission grants.'}</p>
      <div className="resources-actions"><button className="btn" onClick={()=>setShowNew(false)}>Cancel</button>
        <button className="btn btn-primary" type="button" disabled={busy||!name.trim()||(isMcp&&!acceptableConnection)}
          onClick={()=>void run(create)}><Icon name="check"/> Save private draft</button></div>
    </div>}
    {resource && <>
      <div className="resources-kind-focus">
        <div className="resources-kind-identity">
          <span className={'resources-glyph is-'+type}><Icon name={isMcp?'plug':'bot'}/></span>
          <div><strong>{resource.name}</strong><p>{resource.description||'Local configuration record'}</p></div>
          <span className="resources-project-layer is-private"><Icon name="shield-check"/> Private</span>
        </div>
        <p className="resources-kind-caution">{isMcp
          ? 'Configuration only · MCP server is not running or connected. Secret values must stay in a separate local vault.'
          : 'Definition only · No Agent process, tool permission or session has been created.'}</p>
      </div>
      <ResourceDetails item={resource} busy={busy} run={run} onNotice={onNotice} backHref={path} backLabel={'Back to '+label}/>
    </>}
    {!resource && <>
      <div className="resources-kind-toolbar">
        <label className="resources-search"><Icon name="search"/>
          <input type="search" aria-label={'Search '+label} placeholder={'Search '+label.toLowerCase()+'...'}
            value={search} onChange={event=>setSearch(event.target.value)}/></label>
        <span>{list.length} saved records</span>
      </div>
      {list.length ? <div className="resources-kind-grid">
        {list.map(item=><article key={item.id} className="resources-kind-card">
          <div className="resources-kind-card-head">
            <span className={'resources-glyph is-'+type}><Icon name={isMcp?'plug':'bot'}/></span>
            <span className="resources-status-badge">{item.hasDraft?'Draft':item.latestReviewState||'Saved version'}</span>
          </div>
          <h3>{item.name}</h3>
          <p>{item.description|| (isMcp?'MCP server configuration':'Agent instructions and behavior')}</p>
          <div className="resources-kind-tags">
            {(item.tags.length?item.tags:[isMcp?'Connection':'Role']).slice(0,3).map(tag=>
              <span key={tag}>{tag}</span>)}
          </div>
          <AppLink className="resources-card-detail" to={path+'/'+item.id}>
            {isMcp?'Inspect configuration':'Open definition'} <Icon name="chevron-right"/>
          </AppLink>
        </article>)}
      </div> : <div className="resources-empty">
        <Icon name={isMcp?'plug':'bot'}/><h3>No {label.toLowerCase()} yet</h3>
        <p className="muted">{isMcp?'Collect a configuration without executing its server.'
          :'Create an Agent role without launching it.'}</p>
        <button className="btn btn-primary" onClick={()=>setShowNew(true)}><Icon name="plus"/> New {isMcp?'MCP':'Agent'}</button>
      </div>}
    </>}
  </div>;
}

function Studio({ busy, run, onCreated }: {
  busy: boolean; run: (work: () => Promise<unknown>) => Promise<void>; onCreated: (resource: Detail) => void;
}) {
  const [type, setType] = useState<ResourceType>('skill');
  const [name, setName] = useState('');
  const [category, setCategory] = useState('');
  const [description, setDescription] = useState('');
  const [license, setLicense] = useState('');
  return <div className="resources-panel resources-create">
    <p className="resources-eyebrow">RESOURCE STUDIO</p><h2>Make something reusable</h2>
    <p className="muted">Create a private draft. Save the files, create a version, then approve it in the Skill details when ready.</p>
    {type === 'skill' && <label className="resources-panel">Upload a Skill ZIP
      <input type="file" accept=".zip,application/zip" disabled={busy} onChange={event => {
        const file = event.currentTarget.files?.[0];
        event.currentTarget.value = '';
        if (!file) return;
        void run(async () => {
          if (file.size > 16 * 1024 * 1024) throw new Error('Choose a ZIP smaller than or equal to 16 MiB.');
          const archive = await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
            reader.onerror = () => reject(new Error('Could not read the selected ZIP.'));
            reader.readAsDataURL(file);
          });
          onCreated(await request<Detail>('create-skill-from-zip', { archive }));
        });
      }} />
      <small>Choose a ZIP containing one SKILL.md to create a private draft with its files.</small>
    </label>}
    <div className="resources-form-grid">
      <label>Resource type<select value={type} onChange={e => setType(e.target.value as ResourceType)}>
        {TYPES.filter(t => t.type !== 'all').map(t => <option key={t.type} value={t.type}>{t.label}</option>)}
      </select></label>
      <label>Name<input value={name} onChange={e => setName(e.target.value)} maxLength={120} placeholder="e.g. architecture-review" /></label>
      <label>Category<input value={category} onChange={e => setCategory(e.target.value)} maxLength={100} placeholder="Engineering" /></label>
      <label>License (optional)<select value={license} onChange={e => setLicense(e.target.value)}>
        <option value="">Private · unspecified</option>
        {['company-approved-internal','MIT','Apache-2.0','BSD-3-Clause','CC-BY-4.0'].map(value =>
          <option value={value} key={value}>{value === 'company-approved-internal' ? 'Private-use license (legacy)' : value}</option>)}
      </select></label>
      <label className="resources-wide">Description<textarea rows={3} maxLength={1500} value={description}
        onChange={e => setDescription(e.target.value)} placeholder="When should an agent use this resource?" /></label>
    </div>
    <button className="btn btn-primary" type="button" disabled={busy || !name.trim()} onClick={() =>
      void run(async () => onCreated(await request<Detail>('create-draft', {
        type, name, category, description, source: { license, type:'created' },
      })))}><Icon name="plus" /> Create draft</button>
  </div>;
}

function Discover({ busy, run, onImported }: {
  busy: boolean; run: (work: () => Promise<unknown>) => Promise<void>; onImported: (resource: Detail) => void;
}) {
  const [sourceType, setSourceType] = useState<'local' | 'url'>('local');
  const [source, setSource] = useState('');
  const [preview, setPreview] = useState<Imported | null>(null);
  return <div className="resources-panel">
    <p className="resources-eyebrow">DISCOVER</p><h2>Bring in a new Skill</h2>
    <p className="muted">Import from a local WSL Skill folder or ZIP, or a public GitHub/GitLab repository.
      Imported content is untrusted and never executed. Only supported public repository URLs are accepted.</p>
    <div className="resources-form-grid">
      <label>Source type<select value={sourceType} onChange={e => { setSourceType(e.target.value as 'local' | 'url'); setPreview(null); }}>
        <option value="local">Local folder / ZIP</option><option value="url">Public Git repository</option>
      </select></label>
      <label>Path or URL<input value={source} onChange={e => { setSource(e.target.value); setPreview(null); }}
        placeholder={sourceType === 'local' ? '/home/user/skills/my-skill' : 'https://github.com/org/repository'} /></label>
    </div>
    <button className="btn" type="button" disabled={busy || !source.trim()} onClick={() =>
      void run(async () => setPreview(await request<Imported>('import-preview', { source, sourceType })))}>
      <Icon name="eye" /> Preview &amp; scan
    </button>
    {preview && <div className="resources-inspect">
      <h3>{preview.name}</h3><p>{filesOf(preview.files).length} files · {preview.security.risk} risk</p>
      <Findings findings={preview.security.findings} risk={preview.security.risk} />
      <details><summary>Original SKILL.md</summary><pre>{asText(preview.files['SKILL.md'])}</pre></details>
      <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void run(async () =>
        onImported(await request<Detail>('create-draft', {
          type: preview.type, name: preview.name, description: preview.description,
          files: preview.files, source: preview.source,
        })))}>Save as private draft</button>
    </div>}
  </div>;
}

function VersionFileReader({files,directories=[]}:{files:Files;directories?:string[]}){
  const [chosen,setChosen]=useState('');
  const active=chosen in files?chosen:('SKILL.md' in files?'SKILL.md':filesOf(files)[0]||'');
  return <div className="skill-file-workspace"><FileTree paths={filesOf(files)} directories={directories} active={active} onSelect={setChosen}/><SmartFileEditor key={active} path={active} files={files} value={files[active]} readOnly/></div>;
}
function ResourceDetails({ item, busy, run, onNotice, backHref='/resources/skills', backLabel='Back to Skills' }: {
  item: Detail; busy: boolean; run: (work: () => Promise<unknown>) => Promise<void>; onNotice: (value: string) => void;
  backHref?:string;backLabel?:string;
}) {
  const [files, setFiles] = useState<Files>(item.draft?.files || {});
  const [license, setLicense] = useState('');
  const [directories,setDirectories]=useState<string[]>(item.draft?.directories||[]);
  const [savedDraft,setSavedDraft]=useState<Draft|null>(item.draft);
  const [saving,setSaving]=useState(false);
  const [saveError,setSaveError]=useState('');
  const [versionLabel,setVersionLabel]=useState('');
  const draftStamp=(f:Files,l:string,d:string[])=>JSON.stringify([stamp(f,l),[...d].sort()]);
  const local=useRef({files,license,directories,savedDraft});
  local.current={files,license,directories,savedDraft};
  const baselineRef = useRef('');
  const saveInFlight=useRef<Promise<boolean>|null>(null);
  const [selectedVersionId, setSelectedVersionId] = useState('');
  const [version, setVersion] = useState<Version | null>(null);
  const [inspectionError, setInspectionError] = useState('');
  useEffect(() => {
    const nextFiles = item.draft?.files || {};
    const nextLicense = typeof item.draft?.source.license === 'string' ? item.draft.source.license : '';
    const dirs=item.draft?.directories||[];
    setFiles(nextFiles);setLicense(nextLicense);setDirectories(dirs);setSavedDraft(item.draft);
    baselineRef.current=draftStamp(nextFiles,nextLicense,dirs);
    setSaveError('');setVersionLabel('');
  }, [item.id, item.draft?.id]);
  useEffect(()=>setSelectedVersionId(''),[item.id]);
  const versionId = selectedVersionId || item.versions[0]?.id || '';
  useEffect(() => {
    if (!versionId) { setVersion(null); return; }
    let active = true;
    void readVersion(versionId).then(result => { if (active) { setVersion(result); setInspectionError(''); } })
      .catch(cause => { if (active) setInspectionError(String(cause)); });
    return () => { active = false; };
  }, [versionId, item.versions]);
  const isDirty=useCallback(()=>draftStamp(local.current.files,local.current.license,local.current.directories)!==baselineRef.current,[]);
  const dirty=isDirty();
  const saveDraft=useCallback(async()=>{
    if(saveInFlight.current)await saveInFlight.current;
    const sent=local.current;
    if(!sent.savedDraft||!isDirty())return true;
    setSaving(true);setSaveError('');
    const task=(async()=>{
      try{
        const result=await request<Detail>('update-draft',{resourceId:item.id,baseRevision:sent.savedDraft!.revision,
          files:sent.files,source:{...sent.savedDraft!.source,license:sent.license},...(item.type==='skill'?{directories:sent.directories}:{})});
        if(!result.draft)throw new Error('Draft no longer exists');
        baselineRef.current=draftStamp(sent.files,sent.license,sent.directories);
        local.current={...local.current,savedDraft:result.draft};setSavedDraft(result.draft);
        notifyDraftChange();return true;
      }catch(e){setSaveError(String(e));return false;}
      finally{setSaving(false);}
    })();
    saveInFlight.current=task;const result=await task;saveInFlight.current=null;return result;
  },[item.id,item.type,isDirty]);
  useEffect(()=>{
    if(!item.draft)return;
    return registerEditor('resource-draft:'+item.id,{dirty:isDirty,save:saveDraft,discard:()=>{
      const saved=local.current.savedDraft;if(!saved)return;
      setFiles(saved.files);setDirectories(saved.directories||[]);setLicense(typeof saved.source.license==='string'?saved.source.license:'');notifyDraftChange();
    }});
  },[item.id,item.draft?.id,isDirty,saveDraft]);
  useEffect(()=>{
    if(item.type!=='skill'||!item.draft||!dirty||saving||busy||saveError)return;
    const timer=window.setTimeout(()=>void saveDraft(),1500);return()=>window.clearTimeout(timer);
  },[files,directories,license,dirty,saving,busy,saveError,item.type,item.draft?.id,saveDraft]);

  return <div className="resources-panel resources-detail-page">
    <AppLink to={backHref} className="resources-back"><Icon name="arrow-left" /> {backLabel}</AppLink>
    <div className="resources-detail-heading">
      <div><p className="resources-eyebrow">{TYPE_LABEL[item.type]} / {item.category || 'Uncategorized'}</p>
        <h2>{item.name}</h2><p className="muted">{item.description || 'A reusable AI resource.'}</p></div>
      <span className="resources-pill">{item.versions.length} version{item.versions.length === 1 ? '' : 's'}</span>
    </div>
    {item.draft && <>
      <Source source={item.draft.source} />
      <div className="resources-editor-head"><h3>Edit draft</h3><span>{saving?'Saving…':dirty?'Unsaved changes':'Saved'} · Revision {savedDraft?.revision}</span></div>
      {saveError&&<p className="error-bar" role="alert">{saveError}</p>}
      <fieldset className="skill-edit-fieldset" disabled={busy}><SkillDraftTree tree={{files,directories}} skillId={item.type==='skill'?item.id:undefined} protectEntry={item.type==='skill'} onChange={tree=>{setFiles(tree.files);setDirectories(tree.directories);notifyDraftChange();}}/></fieldset>
      <label>License (optional)<select value={license} onChange={e => { setLicense(e.target.value); notifyDraftChange(); }}>
        <option value="">Private · unspecified</option>
        {['company-approved-internal','MIT','Apache-2.0','BSD-3-Clause','CC-BY-4.0'].map(v =>
          <option value={v} key={v}>{v === 'company-approved-internal' ? 'Private-use license (legacy)' : v}</option>)}
      </select></label>
      <div className="resources-actions">
        <button className="btn" disabled={busy||saving||!dirty} onClick={() => void saveDraft().then(ok=>{if(ok)onNotice('Draft saved');})}><Icon name="check" /> Save draft</button>
        {item.type==='skill'&&<label>Version label (optional)<input value={versionLabel} onChange={e=>setVersionLabel(e.target.value)} placeholder="1.2.0"/></label>}
        <button className="btn btn-primary" disabled={busy || saving || dirty || !savedDraft} onClick={() => void run(async () => {
          await request('snapshot', { resourceId: item.id, baseRevision: savedDraft?.revision,...(item.type==='skill'?{label:versionLabel}:{}) });
          onNotice('Version created. Approve it directly below whenever you are ready.');
        })}><Icon name="git-commit" /> Create version</button>
      </div>
      <small className="muted">Save first, then create a version. Unsaved changes will never be silently published.</small>
    </>}
    {item.versions.length > 0 && <section className="resources-version-section">
      <div className="resources-editor-head"><h3>Version library</h3>
        {!item.draft && <button className="btn" disabled={busy} onClick={() => void run(async () =>
          request('start-revision', { resourceId: item.id, versionId }))}>
          <Icon name="edit" /> Edit as new draft
        </button>}</div>
      <label>Selected version<select value={versionId} onChange={e => setSelectedVersionId(e.target.value)}>
        {item.versions.map(v => <option value={v.id} key={v.id}>v{v.label||v.sequence} · {v.review_state} · {fmt(v.created)}</option>)}
      </select></label>
      {inspectionError && <p role="alert">{inspectionError}</p>}
      {version && version.id === versionId && <div className="resources-version-view">
        <div className="resources-version-tools">
          <span className={'resources-status-badge is-' + (version.review_state === 'approved' ? 'ready' :
            version.review_state === 'pending' ? 'pending' : 'draft')}>{version.review_state}</span>
          <span className="resources-pill">v{version.label||version.sequence}</span>
          <button className="btn" onClick={() => void exportZip(version.id,item.type==='skill')
            .catch(cause => setInspectionError(String(cause)))}><Icon name="download" /> Export</button>
          {version.review_state === 'pending' && <button className="btn btn-primary" disabled={busy}
            onClick={() => void run(async () => {
              await approve(version.id);
              onNotice(item.name + ' v' + version.sequence + ' approved');
            })}><Icon name="check" /> Approve</button>}
          {version.review_state === 'approved' && item.type === 'skill' &&
            <AppLink className="btn btn-primary" to={'/resources/deployments?resourceId=' + item.id}>
              <Icon name="download" /> Install to agent
            </AppLink>}
        </div>
        <Source source={version.source} />
        <Findings findings={version.findings || []} risk={version.risk} />
        <div className="resources-file-reader">
          <strong>Files · {filesOf(version.files).length}</strong>
          <VersionFileReader files={version.files||{}} directories={version.directories||[]}/>
        </div>
        <small className="muted">SHA-256: <code>{version.sha256}</code></small>
      </div>}
    </section>}
    {item.type==='skill'&&<SkillUpstreamPanel key={item.id} resourceId={item.id} source={savedDraft?.source||version?.source} blocked={dirty||saving||busy} onMerged={()=>void run(async()=>{
      const next=await readDetail(item.id);
      if(next.draft){
        const l=typeof next.draft.source.license==='string'?next.draft.source.license:'';
        const d=next.draft.directories||[];
        baselineRef.current=draftStamp(next.draft.files,l,d);
        setFiles(next.draft.files);setDirectories(d);setLicense(l);setSavedDraft(next.draft);notifyDraftChange();
      }
      onNotice('Selected upstream changes saved to draft.');
    })}/>}
    {item.versions.length === 0 && !item.draft && <p className="muted">No versions yet.</p>}
  </div>;
}

function Deployments({ busy, run, revision }: {
  busy: boolean; run: (work: () => Promise<unknown>) => Promise<void>; revision: number;
}) {
  const [resources, setResources] = useState<Resource[]>([]);
  const [versions, setVersions] = useState<Version[]>([]);
  const [history, setHistory] = useState<Deployment[]>([]);
  const [resourceId, setResourceId] = useState(() => new URLSearchParams(window.location.search).get('resourceId') || '');
  const [versionId, setVersionId] = useState('');
  const [agent, setAgent] = useState('codex');
  const [scope, setScope] = useState('project');
  const [projectRoot, setProjectRoot] = useState('');
  const [replace, setReplace] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  useEffect(() => {
    void Promise.all([request<Resource[]>('list'), request<Deployment[]>('deployments')])
      .then(([list, deployed]) => { setResources(list.filter(item => item.type === 'skill')); setHistory(deployed); });
  }, [revision]);
  useEffect(() => {
    if (!resourceId) { setVersions([]); return; }
    void readDetail(resourceId).then(item => {
      const allowed = item.versions.filter(v => v.review_state === 'approved');
      setVersions(allowed);
      setVersionId(current => allowed.some(v => v.id === current) ? current : allowed[0]?.id || '');
    }).catch(() => setVersions([]));
  }, [resourceId, revision]);
  const params = { versionId, agent, scope, projectRoot };
  const reset = () => { setPlan(null); setReplace(false); };
  return <div className="resources-panel">
    <p className="resources-eyebrow">AGENT DEPLOYMENTS</p><h2>Install your approved Skills</h2>
    <p className="muted">Choose a destination and preview the files before installing. No imported script or MCP server is executed by the Hub.</p>
    <div className="resources-form-grid">
      <label>Skill<select value={resourceId} onChange={e => { setResourceId(e.target.value); reset(); }}>
        <option value="">Select a Skill</option>
        {resources.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
      </select></label>
      <label>Version<select value={versionId} onChange={e => { setVersionId(e.target.value); reset(); }}>
        <option value="">Select an approved version</option>
        {versions.map(v => <option key={v.id} value={v.id}>v{v.sequence} · {v.sha256.slice(0, 12)}</option>)}
      </select></label>
      <label>Agent<select value={agent} onChange={e => { setAgent(e.target.value); reset(); }}>
        {['codex', 'claude-code', 'cursor', 'opencode'].map(name => <option key={name} value={name}>{name}</option>)}
      </select></label>
      <label>Scope<select value={scope} onChange={e => { setScope(e.target.value); reset(); }}>
        <option value="project">Project</option><option value="global">Global · WSL</option>
      </select></label>
      {scope === 'project' && <label className="resources-wide">WSL project directory
        <input value={projectRoot} onChange={e => { setProjectRoot(e.target.value); reset(); }}
          placeholder="/home/user/my-project" />
      </label>}
    </div>
    <button className="btn" disabled={busy || !versionId || (scope === 'project' && !projectRoot)}
      onClick={() => void run(async () => setPlan(await request<Plan>('deployment-preview', params)))}>
      <Icon name="eye" /> Preview installation
    </button>
    {plan && <div className="resources-inspect">
      <h3>Ready to install</h3>
      <p>Destination: <code>{plan.target}</code></p>
      <p>Risk: {plan.risk} · {plan.conflict ? 'Existing files at destination' : 'No name conflict'}</p>
      {plan.conflict && <label className="resources-check"><input type="checkbox" checked={replace}
        onChange={e => setReplace(e.target.checked)} />
        Back up and replace existing files (rollback available).
      </label>}
      <button className="btn btn-primary" disabled={busy || (plan.conflict && !replace)} onClick={() => {
        if (!window.confirm('Install this approved version at ' + plan.target + '?')) return;
        void run(async () => {
          await request('deploy', { ...params, confirmation: 'Install this reviewed version',
            expectedTargetHash: plan.existingHash, onConflict: plan.conflict ? 'replace' : 'reject' });
          reset();
        });
      }}><Icon name="download" /> Install Skill</button>
    </div>}
    <h3>Installed &amp; history</h3>
    {history.length === 0 && <p className="muted">No installations tracked yet.</p>}
    <div className="resources-deploy-list">{history.map(item => <div className="resources-deployment" key={item.id}>
      <div><strong>{item.agent} · {item.scope}</strong><small>{item.target}</small>
        <small>{item.state} · {item.drifted ? 'Changed outside Hub' : 'Hash verified'}</small></div>
      <button className="btn" disabled={busy || item.state !== 'installed' || item.drifted}
        onClick={() => {
          if (!window.confirm('Roll back this installation? Changed files will not be overwritten.')) return;
          void run(async () => request('rollback', { deploymentId: item.id, confirmation: 'Rollback this deployment' }));
        }}><Icon name="history" /> Rollback</button>
    </div>)}</div>
  </div>;
}
