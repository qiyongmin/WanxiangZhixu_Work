import { useMemo, useState } from 'react';
import { get } from '../../lib/api';
import { localNow } from '../../lib/dates';
import { emptyFilters, type TaskFilterState } from '../../lib/filters';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath, useAppPath } from '../../lib/router';
import { openQuickAdd } from '../../lib/ui';
import type { NodeDTO, TabId, TreeNode, TreeView, TasksView } from '../../lib/types';
import { Icon, type IconName } from '../icons';
import { IconMenu } from '../Menu';
import { MaterialsWorkspaceV4 as MaterialsTab } from '../materials/MaterialsWorkspaceV4';
import { NotesTab } from '../notes/NotesTab';
import { JournalTab } from '../notes/JournalTab';
import { TasksBrowser, useTasksViewState } from '../tasks/TasksBrowser';
import { tasksKey } from '../tasks/TasksTab';
import { useTaskMover } from '../tasks/useTaskMover';
import { ActivityTab } from './ActivityTab';
import { Briefing } from './Briefing';
import { SummaryBlock } from './OverviewTab';

export const isExplorerKind = (kind: NodeDTO['kind']): boolean =>
  kind === 'initiative' || kind === 'topic' || kind === 'knowledge_collection';

export function explorerChildren(tree: TreeView | undefined, parentId: string): TreeNode[] {
  return tree?.nodes.filter(entry => entry.parentId === parentId) ?? [];
}

/** L1 always owns its Canvas. Never implicitly select the first Workstream. */
export function explorerSelection(_path: string, _tab: TabId, _children: TreeNode[]): null {
  return null;
}
export type ExplorerPanel = 'workstreams' | 'tasks' | 'journal' | 'notes' | 'materials' | 'activity' | 'brief';
export function explorerPanel(path: string, tab: TabId): ExplorerPanel {
  if(tab !== 'overview') return tab;
  const legacyPanel=new URLSearchParams(path.split('?')[1] ?? '').get('panel');
  return legacyPanel === 'brief' ? 'brief' : legacyPanel === 'tasks' ? 'tasks' : 'workstreams';
}
/** Workstreams reuses L1 /overview, so existing bookmarks and L1 URLs stay stable. */
export function explorerUrl(rootId: string, panel: ExplorerPanel, childId: string | null): string {
  const tab: TabId = panel === 'brief' || panel === 'workstreams' ? 'overview' : panel;
  if (childId) return nodePath(childId, tab);
  return nodePath(rootId, tab) + (panel === 'brief' ? '?panel=brief' : '');
}

const L1_TABS: readonly { id: 'workstreams' | 'journal' | 'notes' | 'materials'; label: string; icon: IconName }[] = [
  { id: 'workstreams', label: 'Overview', icon: 'overview' },
  { id: 'journal', label: 'Journal', icon: 'history' },
  { id: 'notes', label: 'Notes', icon: 'note' },
  { id: 'materials', label: 'Materials', icon: 'folder' },
];

function isWorkstreamKind(item: TreeNode): boolean {
  return item.kind === 'workstream' || item.kind === 'campaign';
}

/** L1 canvas (V3.9): Overview is the Briefing; ?view=all opens the full project Tasks list. */
export function InitiativeExplorer({ node, tab, tree }: {
  node: NodeDTO; tab: TabId; tree: TreeView | undefined;
}) {
  const path = useAppPath();
  const panel = explorerPanel(path, tab);
  const allTasks = new URLSearchParams(path.split('?')[1] ?? '').get('view') === 'all';
  const activeTab = panel === 'tasks' ? 'workstreams' : panel;
  const allChildren = useMemo(() => explorerChildren(tree, node.id), [tree, node.id]);
  const workstreams = allChildren.filter(isWorkstreamKind);
  const groupLabel = node.kind === 'topic' ? 'Campaigns' : 'Workstreams';
  const [filters, setFilters] = useState<TaskFilterState>(emptyFilters);
  const [viewState, setViewState] = useTasksViewState();
  const queryKey = tasksKey(node.id, false);
  const query = useQuery<TasksView>(queryKey, signal =>
    get<TasksView>('tasks', { scope: 'node', id: node.id, direct: 0, now: localNow() }, { signal }));
  const { move, dialog } = useTaskMover(queryKey);
  const sourceOptions = useMemo(() => [
    { id: node.id, label: 'This L1 only' },
    ...workstreams.map(entry => ({ id: entry.id, label: entry.title })),
  ], [node.id, workstreams]);

  const changeTab = (next: ExplorerPanel) => navigate(explorerUrl(node.id, next, null));
  return (
    <section className="initiative-explorer l1-project-canvas" data-l1-explorer="true"
      data-l1-canvas="v3" data-l1-kind={node.kind} data-root-id={node.id}
      data-selected-id={node.id}>
      <div className="workspace-tab-tools"><nav className="l1-explorer-panels l1-canvas-tabs" aria-label="Project Canvas content">
        {L1_TABS.map(({ id: item, label, icon }) => (
          <button type="button" key={item} aria-current={activeTab === item ? 'page' : undefined}
            aria-label={label}
            className={activeTab === item ? 'l1-panel-button is-active' : 'l1-panel-button'}
            onClick={() => changeTab(item)}>
            <Icon name={icon} size={18}/>
            <span>{label}</span>
          </button>
        ))}
        <IconMenu label="More" icon="more" align="end"
          items={[{key:'activity',label:'Activity / Revision history',icon:'history',
            onSelect:()=>changeTab('activity')},
          {key:'brief',label:'Brief',icon:'overview',onSelect:()=>changeTab('brief')}]}/>
      </nav></div>
      <div className="l1-canvas-content" data-l1-panel={activeTab}>
        {activeTab === 'workstreams' && !allTasks ? <Briefing node={node} streams={workstreams} query={query}
          groupLabel={groupLabel} queryKey={queryKey} onAllTasks={() => navigate(nodePath(node.id) + '?view=all')}/> : null}
        {activeTab === 'workstreams' && !allTasks ? dialog : null}
        {activeTab === 'workstreams' && allTasks ? <section className="l1-canvas-tasks-panel" aria-label="Project Tasks">
          <div className="l1-canvas-panel-heading">
            <button type="button" className="link-button" onClick={() => navigate(nodePath(node.id))}>← Overview</button>
            <h2>All tasks</h2>
          </div>
          <TasksBrowser query={query} queryKey={queryKey} filters={filters} compact
            onFiltersChange={setFilters} view={viewState.view}
            onViewChange={view => setViewState({view})}
            sourceOptions={sourceOptions} projectRootId={node.id} inlineDue
            onStatusChange={(task,to)=>{void move(task,to);}}
            {...(!node.archivedAt ? { onCreate: () => openQuickAdd('', node.id, node.id) } : {})}/>
          {dialog}
        </section> : null}
        <div className="l1-canvas-notes" hidden={activeTab !== 'notes'}>
          <NotesTab key={node.id} node={node} focused/>
        </div>
        {activeTab === 'journal' ? <JournalTab node={node}/> : null}
        {activeTab === 'materials' ? <MaterialsTab node={node}/> : null}
        {activeTab === 'activity' ? <ActivityTab node={node}/> : null}
        {activeTab === 'brief' ? <SummaryBlock node={node}/> : null}
      </div>
    </section>
  );
}
