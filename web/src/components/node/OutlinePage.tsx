// V3.10 L2 page (layout C): tasks first, full width; a task opens in place under its line.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { get } from '../../lib/api';
import { captureTask } from '../../lib/capture';
import { localNow } from '../../lib/dates';
import { describeError } from '../../lib/errors';
import { sortTasks } from '../../lib/filters';
import { isComposing } from '../../lib/keyboard';
import { keys } from '../../lib/nodeData';
import { canHaveChild } from '../../lib/nodeForm';
import { showNotice } from '../../lib/notice';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath, useAppPath } from '../../lib/router';
import { archiveNode, updateNode } from '../../lib/taskWrite';
import type { NodeDTO, TasksView } from '../../lib/types';
import { Icon } from '../icons';
import { IconMenu } from '../Menu';
import { tasksKey } from '../tasks/TasksTab';
import { TaskOpenContext } from '../tasks/taskOpen';
import { TaskDrawer } from './TaskDrawer';
import { TaskBoard, usePageBoard } from './Briefing';
import { InlineProperties } from './InlineProperties';
import { ItemMaterialsBox, ItemNotesBox, rootIdOf, TaskDescription } from './ItemPanels';
import { NeedsYou, PageComposer, TaskLine } from './PageParts';
import { Backlinks } from '../notes/NotebookExtras';

const directTasks = (id: string) => (signal: AbortSignal) =>
  get<TasksView>('tasks', { scope: 'node', id, direct: 1, now: localNow() }, { signal });

/** Inline "+ Add task": Enter adds and keeps the box open for the next one. */
export function AddTaskLine({ parentId, label = 'Add task' }: { parentId: string; label?: string }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  const add = async () => {
    const title = text.trim();
    if (!title || busy) return;
    setBusy(true);
    try {
      const result = await captureTask(parentId, title);
      setText('');
      showNotice('Task added: ' + result.node.title);
    } catch (error) { showNotice('Task not added: ' + describeError(error)); }
    finally { setBusy(false); window.setTimeout(() => input.current?.focus(), 0); }
  };
  const onKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Enter' && !isComposing(event.nativeEvent)) { event.preventDefault(); void add(); }
    else if (event.key === 'Escape') { setText(''); setOpen(false); }
  };
  if (!open) return <button type="button" className="link-button add-line" onClick={() => setOpen(true)}>
    <Icon name="plus" size={14}/> {label}</button>;
  return <div className="task-line task-line-new">
    <span className="task-line-check" aria-hidden="true"/>
    <input ref={input} value={text} disabled={busy} aria-label="New task title" placeholder="Task title, Enter to add · Esc to close"
      onChange={(event) => setText(event.target.value)} onKeyDown={onKey}
      onBlur={() => { if (!text.trim()) setOpen(false); }}/>
  </div>;
}

/** Right-hand panel for one selected task. */
export function TaskContext({ taskId, rootId, onClose, onOpenTask }: { taskId: string; rootId: string; onClose: () => void; onOpenTask?: (id: string) => void }) {
  const query = useQuery<NodeDTO>(keys.node(taskId), (signal) => get<NodeDTO>('node', { id: taskId }, { signal }));
  const node = query.data;
  const subs = useQuery<TasksView>(tasksKey(taskId, true), directTasks(taskId), { enabled: Boolean(node?.childCount) });
  if (!node) return <p className="muted" role={query.status === 'error' ? 'alert' : 'status'}>
    {query.status === 'error' ? 'This task could not be loaded: ' + describeError(query.error) : 'Loading…'}</p>;
  const rename = async () => {
    const title = window.prompt('Rename task', node.title)?.trim();
    if (!title || title === node.title) return;
    try { await updateNode(node.id, node.revision, { title }); }
    catch (error) { showNotice('Not renamed: ' + describeError(error)); }
  };
  const archive = async () => {
    if (!window.confirm(`Archive "${node.title}"? You can restore it from Settings → Removed.`)) return;
    try { await archiveNode(node.id, node.revision); onClose(); showNotice('Archived: ' + node.title); }
    catch (error) { showNotice('Not archived: ' + describeError(error)); }
  };
  return <div className="outline-context-body" data-context-id={node.id}>
    <header className="outline-context-head">
      <h2>{node.title}</h2>
      <IconMenu label="Task actions" icon="more" align="end" items={[
        { key: 'rename', label: 'Rename', icon: 'edit', onSelect: () => void rename() },
        { key: 'activity', label: 'Activity / Revision history', icon: 'history', onSelect: () => navigate(nodePath(node.id, 'activity')) },
        { key: 'archive', label: 'Archive', icon: 'archive', disabled: Boolean(node.archivedAt), onSelect: () => void archive() },
      ]}/>
      <button type="button" className="btn btn-icon outline-context-close" aria-label="Close task" title="Close" onClick={onClose}>
        <Icon name="close" size={15}/></button>
    </header>
    <div className="outline-context-props"><InlineProperties key={node.id} node={node}/></div>
    <TaskDescription node={node}/>
    {!node.archivedAt ? <PageComposer targetId={node.id} targetLabel={node.title}/> : null}
    {node.childCount ? <section className="outline-subtasks" aria-label="Sub-tasks">
      <h3 className="page-label">Sub-tasks</h3>
      <div className="task-lines">{sortTasks(subs.data?.items ?? []).map((t) =>
        <TaskLine key={t.id} task={t} onOpen={() => (onOpenTask ? onOpenTask(t.id) : navigate(nodePath(t.id)))}/>)}</div>
    </section> : null}
    <div className="item-boxes">
      <ItemNotesBox nodeId={node.id} rootId={rootId} limit={4} compact hideAdd/>
      <ItemMaterialsBox nodeId={node.id} rootId={rootId} limit={5} compact hideAdd/>
    </div>
    <Backlinks nodeId={rootId} itemId={node.id} compact/>
  </div>;
}

/** The L2 (or deeper historical item) page. */
export function OutlinePage({ node, extra }: { node: NodeDTO; extra?: ReactNode }) {
  const path = useAppPath();
  const params = new URLSearchParams(path.split('?')[1] ?? '');
  const selectedId = params.get('task') ?? params.get('focus');
  const rootId = rootIdOf(node);
  const query = useQuery<TasksView>(tasksKey(node.id, true), directTasks(node.id));
  const all = useMemo(() => sortTasks(query.data?.items ?? []), [query.data]);
  const open = all.filter((t) => t.status !== 'Done');
  const done = all.filter((t) => t.status === 'Done').sort((a, b) => (b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''));
  const [showDone, setShowDone] = useState(() => Boolean(selectedId && done.some((t) => t.id === selectedId)));
  const [board, setBoard] = usePageBoard();
  const writable = canHaveChild(node.depth) && !node.archivedAt;
  const select = (id: string | null) => {
    navigate(nodePath(node.id, 'overview') + (id ? '?task=' + encodeURIComponent(id) : ''), { replace: true });
    if (id) window.setTimeout(() => document.querySelector('[data-task-id="' + CSS.escape(id) + '"]')
      ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }), 80);
  };
  useEffect(() => {
    if (selectedId && done.some((t) => t.id === selectedId)) setShowDone(true);
  }, [selectedId, done]);
  const line = (t: (typeof all)[number]) => <div key={t.id} className={t.id === selectedId ? 'task-item is-open' : 'task-item'}>
    <TaskLine task={t} selected={t.id === selectedId} onOpen={() => select(t.id === selectedId ? null : t.id)}/>
    {t.id === selectedId ? <div className="task-item-body"><TaskContext key={t.id} taskId={t.id} rootId={rootId} onClose={() => select(null)}/></div> : null}
  </div>;
  return <div className="outline-page layout-c" data-outline-page="v310">
    <TaskDescription node={node} className="goal-line" label="Goal"
      placeholder="Goal: why this exists, what done looks like"/>
    <NeedsYou tasks={open}/>
    {!node.archivedAt ? <PageComposer targetId={node.id} targetLabel={node.title}/> : null}
    <section id="focus-workstream-tasks" className="page-card outline-tasks" aria-label="Tasks">
      <header className="page-card-head">
        <h2 className="page-label">Tasks <span className="muted">{open.length || ''}</span></h2>
        <span className="seg-switch" role="group" aria-label="Task view">
          <button type="button" aria-pressed={!board} onClick={() => setBoard(false)}><Icon name="list" size={14}/> List</button>
          <button type="button" aria-pressed={board} onClick={() => setBoard(true)}><Icon name="board" size={14}/> Board</button>
        </span>
        {!board && done.length ? <button type="button" className="link-button" aria-expanded={showDone} onClick={() => setShowDone((v) => !v)}>
          {showDone ? 'Hide done' : `Show done (${done.length})`}</button> : null}
      </header>
      {board ? <div className="outline-board lane-kanban">
        {!query.data ? <p className="muted" role="status">Loading…</p> : <TaskOpenContext.Provider value={(t) => select(t.id)}>
          <TaskBoard tasks={all} queryKey={tasksKey(node.id, true)}/></TaskOpenContext.Provider>}
        {selectedId ? <TaskDrawer taskId={selectedId} onClose={() => select(null)} onOpenTask={(id) => select(id)}/> : null}
        {writable ? <div className="page-list-foot"><AddTaskLine parentId={node.id}/></div> : null}
      </div> : <div className="page-card-body">
        {!query.data ? <p className="muted" role="status">{query.status === 'error' ? describeError(query.error) : 'Loading…'}</p> : null}
        <div className="task-lines">{open.map(line)}</div>
        {query.data && !all.length ? <p className="muted page-empty">No tasks yet.</p> : null}
        {writable ? <div className="page-list-foot"><AddTaskLine parentId={node.id}/></div> : null}
        {showDone ? <div className="task-lines is-done-list">{done.map(line)}</div> : null}
      </div>}
    </section>
    <div className="page-card-row">
      <ItemNotesBox nodeId={node.id} rootId={rootId} limit={6} hideAdd/>
      <ItemMaterialsBox nodeId={node.id} rootId={rootId} limit={8} hideAdd/>
    </div>
    {extra}
  </div>;
}
