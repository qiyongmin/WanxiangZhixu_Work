import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { get } from '../../lib/api';
import { nodePath, navigate, useAppPath } from '../../lib/router';
import { useQuery } from '../../lib/queryCache';
import { sanitizeHtml } from '../../lib/sanitize';
import { type MaterialsView, type NodeDTO, type TabId } from '../../lib/types';
import { AppLink } from '../AppLink';
import { Icon } from '../icons';
import { previewTargetOf } from '../materials/MaterialsTab';
import { MaterialsWorkspaceV4 as MaterialsTab } from '../materials/MaterialsWorkspaceV4';
import { NotesTab } from '../notes/NotesTab';
import { PreviewContent, type PreviewTarget } from '../preview/PreviewDrawer';
import { TaskDescription } from './ItemPanels';
import { OutlinePage } from './OutlinePage';
import { ActivityTab } from './ActivityTab';
import { SummaryBlock } from './OverviewTab';

export function isFocusKind(kind: NodeDTO['kind']) {
  return kind === 'workstream' || kind === 'campaign' || kind === 'task' || kind === 'action';
}
const isTask = (node: NodeDTO) => node.kind === 'task' || node.kind === 'action';
/** L3 is the last level for new work; historical L4 records stay accessible. */
export const isTerminalL3 = (node: NodeDTO): boolean => isTask(node) && node.depth === 3;

function WorkstreamBrief({ node }: { node: NodeDTO }) {
  const sanitized = node.summary.html ? sanitizeHtml(node.summary.html) : null;
  return (
    <details className="focus-brief">
      <summary><Icon name="overview" size={17} /> Brief
        <span className="muted">{node.summary.text ? 'View & edit' : 'Not written yet'}</span>
      </summary>
      {sanitized?.ok ? <div className="summary-html" dangerouslySetInnerHTML={{ __html: sanitized.html }} /> : null}
      <SummaryBlock node={node}/>
    </details>
  );
}

function CentralMaterialPreview({ node, refId }: { node: NodeDTO; refId: string }) {
  const query = useQuery<MaterialsView>(`materials:${node.id}:${node.revision}`,
    (signal) => get<MaterialsView>('materials', { id: node.id }, { signal }));
  const target = useMemo<PreviewTarget | null>(() => {
    const data = query.data;
    if (!data) return null;
    const item = [...data.items, ...(data.inherited ?? [])].find((entry) => entry.id === refId || entry.fileId === refId);
    if (item) return previewTargetOf(item);
    const linked = (data.fileHubRefs ?? []).find((item) => item.fileId === refId);
    return linked ? { kind: 'file', fileId: linked.fileId, name: linked.name, size: linked.size, missing: linked.missing } : null;
  }, [query.data, refId]);
  // Return to the Materials tab rather than reopening a closed document.
  const back = () => navigate(nodePath(node.id, 'materials'), { replace: true });
  return (
    <section className="focus-document-preview" aria-label="Material preview">
      <div className="focus-preview-head">
        <button className="btn" type="button" onClick={back}><Icon name="chevron-right" size={15} /> Back to Materials</button>
        <div><h2>{target?.kind === 'file' ? target.name : target?.title ?? 'Material preview'}</h2>
          <span className="muted">Preview from the current Work context</span></div>
      </div>
      {!query.data ? <p className="muted">Loading file reference…</p> : target ? (
        <div className="focus-preview-content"><PreviewContent target={target}/></div>
      ) : <p role="alert">This file is not linked to the current Task or Workstream.</p>}
    </section>
  );
}
/** Role-aware main area. AppShell still owns the real 3 columns, no nested grid. */
export function FocusWorkspace({ node, tab, quickAccess }: { node: NodeDTO; tab: TabId; quickAccess?: ReactNode }) {
  const path = useAppPath();
  const params = new URLSearchParams(path.split('?')[1] ?? '');
  const preview = params.get('preview');
  if (isTerminalL3(node)) return <TaskDocument node={node} tab={tab} preview={preview} quickAccess={quickAccess}/>;
  return <ItemPage node={node} tab={tab} preview={preview} quickAccess={quickAccess}/>;
}

/**
 * V3.9 L2 page (and older deeper items): one page, no tabs.
 * Outline of tasks on the left; the selected task, or this item, on the right
 * (its notes and files come from the L1 project Notebook / Library).
 */
function ItemPage({ node, tab, preview, quickAccess }: { node: NodeDTO; tab: TabId; preview: string | null; quickAccess?: ReactNode }) {
  const task = isTask(node);
  if (preview) return <section className="focus-workspace item-page"><CentralMaterialPreview node={node} refId={preview}/></section>;
  if (tab === 'activity') return <section className="focus-workspace item-page">
    <AppLink className="btn" to={nodePath(node.id)}>← Back to {node.title}</AppLink>
    <ActivityTab node={node}/></section>;
  return <section className="focus-workspace item-page" data-focus-kind={task ? 'task' : 'workstream'} data-focus-role={task ? 'task' : 'workstream'}>
    {quickAccess ? <div className="workspace-tab-tools">{quickAccess}</div> : null}
    <OutlinePage node={node} extra={!task ? <WorkstreamBrief node={node}/> : null}/>
  </section>;
}

/**
 * L3 Task as one page: description, then the Task's own Notes, then Materials.
 * No tab switching; old /notes and /materials URLs land on the same page.
 */
function TaskDocument({ node, tab, preview, quickAccess }: { node: NodeDTO; tab: TabId; preview: string | null; quickAccess?: ReactNode }) {
  const materials = useRef<HTMLDetailsElement>(null);
  // Materials load only when opened, so the Task page stays light.
  const [materialsOpen, setMaterialsOpen] = useState(tab === 'materials');
  useEffect(() => {
    if (tab === 'materials') {
      setMaterialsOpen(true);
      materials.current?.scrollIntoView({ block: 'start' });
    }
  }, [tab]);
  if (preview) return <section className="focus-workspace task-document"><CentralMaterialPreview node={node} refId={preview}/></section>;
  if (tab === 'activity') return <section className="focus-workspace task-document"><ActivityTab node={node}/></section>;
  return <section className="focus-workspace task-document" data-focus-kind="task" data-terminal-l3="true">
    {quickAccess ? <div className="workspace-tab-tools">{quickAccess}</div> : null}
    <TaskDescription node={node}/>
    <section className="task-doc-notes" aria-label="Task Notes">
      <h2 className="task-doc-heading">Notes</h2>
      <NotesTab node={node} focused/>
    </section>
    <details ref={materials} className="task-doc-materials" open={materialsOpen}
      onToggle={(event) => setMaterialsOpen(event.currentTarget.open)}>
      <summary className="task-doc-heading">Materials</summary>
      {materialsOpen ? <MaterialsTab node={node}/> : null}
    </details>
  </section>;
}
