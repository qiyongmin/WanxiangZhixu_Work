// V3.10 L1 page (layout C): one project board (default) or tasks grouped by workstream ("lanes"),
// and a side rail with Recent and the project's own tasks.
import { lazy, Suspense, useMemo, useState } from 'react';
import { isOverdue, localToday } from '../../lib/dates';
import { sortTasks } from '../../lib/filters';
import type { QueryResult } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { readJson, writeJson } from '../../lib/storage';
import type { NodeDTO, Status, TaskRow, TasksView, TreeNode } from '../../lib/types';
import { openChildAdd } from '../../lib/ui';
import { Icon } from '../icons';
import { TaskDescription } from './ItemPanels';
import { AddTaskLine } from './OutlinePage';
import { NeedsYou, PageComposer, RecentList, shortDay, TaskLine } from './PageParts';
import { TaskDrawer, useTaskDrawer } from './TaskDrawer';
import { TaskOpenContext } from '../tasks/taskOpen';

const NOW_RANK: Record<string, number> = { Blocked: 1, 'In Progress': 2, Waiting: 3 };
/** One view setting for the L1 and L2 pages; Board is the default. */
export const PAGE_VIEW_KEY = 'page-task-view';
const Kanban = lazy(() => import('../tasks/Kanban'));
const LaneKanban = lazy(() => import('../tasks/Kanban').then((m) => ({ default: m.LaneKanban })));
export function usePageBoard(): [boolean, (on: boolean) => void] {
  const [board, setBoardState] = useState(() => readJson<'board' | 'list'>(PAGE_VIEW_KEY, (v) => (v === 'list' ? 'list' : v === 'board' ? 'board' : undefined), 'board') === 'board');
  const setBoard = (on: boolean) => { setBoardState(on); writeJson(PAGE_VIEW_KEY, on ? 'board' : 'list'); };
  return [board, setBoard];
}
/** The same board as the L2 page (four status columns, same cards), for one set of tasks. */
export function TaskBoard({ tasks, queryKey }: { tasks: readonly TaskRow[]; queryKey: string }) {
  return <Suspense fallback={<p className="muted" role="status">Loading…</p>}>
    <Kanban tasks={tasks} queryKey={queryKey} today={localToday()} inlineDue/>
  </Suspense>;
}

/** Split a project's tasks into the Briefing lists. Exported for tests. */
export function briefingLists(tasks: readonly TaskRow[], today = localToday()) {
  const open = tasks.filter((t) => t.status !== 'Done');
  const rank = (t: TaskRow) => (isOverdue(t.dueDate, t.status, today) ? 0 : NOW_RANK[t.status] ?? 9);
  const now = sortTasks(open.filter((t) => rank(t) < 9)).sort((a, b) => rank(a) - rank(b));
  const next = sortTasks(open.filter((t) => rank(t) === 9));
  const done = [...tasks.filter((t) => t.status === 'Done')]
    .sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  return { open, now, next, done };
}

interface Lane { item: TreeNode; tasks: TaskRow[]; done: TaskRow[]; total: number; nextDue: string | null; blocked: number }

/** One lane per workstream: its open tasks (most urgent first), done ones, and progress. */
export function streamLanes(streams: readonly TreeNode[], tasks: readonly TaskRow[], today = localToday()): Lane[] {
  return streams.map((item) => {
    const mine = tasks.filter((t) => t.path.some((p) => p.id === item.id));
    const { now, next, done } = briefingLists(mine, today);
    const open = [...now, ...next];
    const nextDue = open.map((t) => t.dueDate).filter((d): d is string => Boolean(d)).sort()[0] ?? null;
    return { item, tasks: open, done, total: mine.length, nextDue, blocked: open.filter((t) => t.status === 'Blocked').length };
  });
}
const MAX_DOTS = 8;
/** Done/total as a short chain of dots (filled = done) plus "done/total". Long lists are scaled to 8 dots. */
export function ProgressDots({ done, total }: { done: number; total: number }) {
  if (!total) return <span className="progress-dots is-empty" title="No tasks yet">no tasks</span>;
  const count = Math.min(total, MAX_DOTS);
  const filled = total <= MAX_DOTS ? done : Math.round((done / total) * MAX_DOTS);
  return <span className="progress-dots" role="img" aria-label={`${done} of ${total} tasks done`} title={`${done} of ${total} tasks done`}>
    <span className="progress-dots-chain" aria-hidden="true">
      {Array.from({ length: count }, (_, i) => <i key={i} className={i < filled ? 'is-done' : undefined}/>)}</span>
    <span className="progress-dots-count" aria-hidden="true">{done}/{total}</span>
  </span>;
}
/** Kept for older callers/tests: progress per workstream. */
export const streamProgress = (streams: readonly TreeNode[], tasks: readonly TaskRow[]) =>
  streamLanes(streams, tasks).map((l) => ({ item: l.item, done: l.done.length, total: l.total, nextDue: l.nextDue, blocked: l.blocked }));

function LaneCard({ lane, writable, onOpen }: { lane: Lane; writable: boolean; onOpen: (t: TaskRow) => void }) {
  const [showDone, setShowDone] = useState(false);
  const { item, tasks, done, total, nextDue, blocked } = lane;
  return <section className="page-card lane" data-l1-child={item.id} aria-label={item.title}>
    <header className="lane-head">
      <button type="button" className="lane-title" onClick={() => navigate(nodePath(item.id))} title={'Open ' + item.title}>
        <Icon name="blocks" size={15}/><span>{item.title}</span><ProgressDots done={done.length} total={total}/></button>
      <span className="lane-meta">
        {blocked ? <span className="task-line-status is-blocked">{blocked} blocked</span> : null}
        {nextDue ? <span>next {shortDay(nextDue)}</span> : null}
      </span>
    </header>
    <div className="page-card-body">
      <div className="task-lines">{tasks.map((t) => <TaskLine key={t.id} task={t} onOpen={onOpen}/>)}</div>
      {!tasks.length ? <p className="muted page-empty">{done.length ? 'All tasks done.' : 'No open tasks.'}</p> : null}
      <div className="page-list-foot">
        {writable ? <AddTaskLine parentId={item.id}/> : null}
        {done.length ? <button type="button" className="link-button" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
          {showDone ? 'Hide done' : `Show done (${done.length})`}</button> : null}
      </div>
      {showDone ? <div className="task-lines is-done-list">{done.map((t) => <TaskLine key={t.id} task={t} onOpen={onOpen}/>)}</div> : null}
    </div>
  </section>;
}

export function Briefing({ node, streams, query, queryKey, groupLabel, onAllTasks }: {
  node: NodeDTO; streams: readonly TreeNode[]; query: QueryResult<TasksView>; queryKey: string; groupLabel: string;
  onAllTasks: () => void; onMove?: (task: TaskRow, to: Status) => void;
}) {
  const tasks = query.data?.items;
  const lists = useMemo(() => briefingLists(tasks ?? []), [tasks]);
  const lanes = useMemo(() => streamLanes(streams, tasks ?? []), [streams, tasks]);
  const direct = useMemo(() => briefingLists((tasks ?? []).filter((t) => t.path.length <= 1)), [tasks]);
  const [board, setBoard] = usePageBoard();
  // V3.12: tasks open in a drawer on this page (?task=), no trip to the L2 page.
  const drawer = useTaskDrawer();
  const open = (task: TaskRow) => drawer.open(task.id);
  const writable = !node.archivedAt;
  const single = node.kind === 'topic' ? 'campaign' : 'workstream';
  const directOpen = [...direct.now, ...direct.next];
  return <div className={board ? 'briefing layout-c is-board' : 'briefing layout-c'} data-briefing="v310">
    <div className="briefing-main">
      <TaskDescription node={node} className="goal-line" label="Goal"
        placeholder="Goal: why this exists, what done looks like"/>
      <NeedsYou tasks={lists.open}/>
      {writable ? <PageComposer targetId={node.id} targetLabel={node.title}/> : null}
      <div className="lanes-head">
        <h2 className="page-label">{board ? 'Tasks' : 'Tasks by ' + single} <span className="muted">{lists.open.length || ''}</span></h2>
        <span className="seg-switch" role="group" aria-label="Task view">
          <button type="button" aria-pressed={!board} onClick={() => setBoard(false)}><Icon name="list" size={14}/> List</button>
          <button type="button" aria-pressed={board} onClick={() => setBoard(true)}><Icon name="board" size={14}/> Board</button>
        </span>
      </div>
      {!tasks ? <p className="muted" role="status">{query.status === 'error' ? 'Tasks could not be loaded.' : 'Loading…'}</p> : null}
      {tasks && board ? <section className="page-card" aria-label="Workstream board">
        <div className="page-card-body lane-kanban">
          <Suspense fallback={<p className="muted" role="status">Loading…</p>}><TaskOpenContext.Provider value={open}>
            <LaneKanban queryKey={queryKey} today={localToday()} inlineDue rows={[
              ...lanes.map((lane) => ({ id: lane.item.id, tasks: lane.tasks, head: <>
                <button type="button" className="lane-title" onClick={() => navigate(nodePath(lane.item.id))} title={'Open ' + lane.item.title}>
                  <Icon name="blocks" size={15}/><span>{lane.item.title}</span><ProgressDots done={lane.done.length} total={lane.total}/></button>
                {lane.blocked || lane.nextDue ? <span className="lane-meta">
                  {lane.blocked ? <span className="task-line-status is-blocked">{lane.blocked} blocked</span> : null}
                  {lane.nextDue ? <span>next {shortDay(lane.nextDue)}</span> : null}</span> : null}
                {writable ? <AddTaskLine parentId={lane.item.id}/> : null}</> })),
              ...(directOpen.length ? [{ id: node.id, tasks: directOpen, head: <>
                <span className="lane-title"><Icon name="tasks" size={15}/><span>Project (no {single})</span></span>
                {writable ? <AddTaskLine parentId={node.id}/> : null}</> }] : []),
            ]}/>
          </TaskOpenContext.Provider></Suspense>
          {!lanes.length ? <p className="muted page-empty">No {groupLabel.toLowerCase()} yet. They are optional: tasks can sit directly in the project.</p> : null}
        </div>
      </section> : null}
      {tasks && !board ? <div className="lanes">
        {lanes.map((lane) => <LaneCard key={lane.item.id} lane={lane} writable={writable} onOpen={open}/>)}
        {!lanes.length ? <p className="muted page-empty">No {groupLabel.toLowerCase()} yet. They are optional: tasks can sit directly in the project.</p> : null}
      </div> : null}
      {writable ? <button type="button" className="link-button add-line" onClick={() => openChildAdd(node.id, node.kind)}>
        <Icon name="plus" size={14}/> Add {single}</button> : null}
      {drawer.taskId ? <TaskDrawer taskId={drawer.taskId} onClose={drawer.close} onOpenTask={drawer.open}/> : null}
      <footer className="page-foot">
        <button type="button" className="link-button" onClick={onAllTasks}>All tasks ({tasks?.length ?? 0}) →</button>
        <button type="button" className="link-button" onClick={() => navigate(nodePath(node.id, 'activity'))}>Activity →</button>
      </footer>
    </div>
    <aside className="briefing-side">
      <section className="page-card" aria-label="Recent">
        <header className="page-card-head"><h2 className="page-label">Recent</h2>
          <button type="button" className="link-button" onClick={() => navigate(nodePath(node.id, 'notes'))}>Notebook →</button></header>
        <div className="page-card-body"><RecentList nodeId={node.id} rootId={node.id} limit={7}/></div>
      </section>
      <section className="page-card" aria-label="Project tasks">
        <header className="page-card-head"><h2 className="page-label">Project tasks <span className="muted">{directOpen.length || ''}</span></h2></header>
        <div className="page-card-body">
          <div className="task-lines">{directOpen.map((t) => <TaskLine key={t.id} task={t} onOpen={open}/>)}</div>
          {tasks && !directOpen.length ? <p className="muted page-empty">Tasks that belong to no {single} show here.</p> : null}
          {writable ? <div className="page-list-foot"><AddTaskLine parentId={node.id}/></div> : null}
        </div>
      </section>
    </aside>
  </div>;
}
