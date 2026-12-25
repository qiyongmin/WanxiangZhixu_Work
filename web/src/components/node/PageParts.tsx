// V3.9 page building blocks shared by the L1 Briefing and the L2 Outline pages.
import { useRef, useState, type DragEvent, type KeyboardEvent } from 'react';
import { ApiError, get, post } from '../../lib/api';
import { captureNote, captureTask, rootOf, taskParentFor } from '../../lib/capture';
import { isOverdue, localToday } from '../../lib/dates';
import { describeError } from '../../lib/errors';
import { MAX_UPLOAD_BYTES, uploadMaterialFile } from '../../lib/fileHub';
import { isComposing } from '../../lib/keyboard';
import { afterWrite } from '../../lib/nodeData';
import { showNotice } from '../../lib/notice';
import { invalidate, useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { offerUndoDone, updateNode } from '../../lib/taskWrite';
import type { MaterialsView, NodeDTO, NodeResult, TaskRow, TreeView } from '../../lib/types';
import { Icon } from '../icons';
import { useConfirmDone } from '../tasks/useTaskMover';

/**
 * One box on every L1/L2 page. Enter saves a note to the target; "/t …" adds a task;
 * dropping (or attaching) a file links it to the target. Shift+Enter adds a line.
 */
export function PageComposer({ targetId, targetLabel, placeholder }: { targetId: string; targetLabel: string; placeholder?: string }) {
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const root = rootOf(tree.data, targetId);
  const save = async () => {
    const value = text.trim();
    if (!value || busy) return;
    setBusy(true);
    try {
      const task = /^\/t(ask)?\s+/i.exec(value);
      if (task) {
        const target = tree.data?.nodes.find((n) => n.id === targetId);
        const parent = target ? taskParentFor(target, tree.data) : undefined;
        if (!parent) throw new Error('This item cannot hold tasks');
        const created = await captureTask(parent.id, value.slice(task[0].length));
        showNotice(`Task added to ${parent.title}`, { label: 'Open', run: () => navigate(nodePath(created.node.id)) });
      } else {
        const note = await captureNote(targetId, value);
        invalidate('notebook-pages:');
        showNotice(`Noted in ${targetLabel}`, { label: 'Open', run: () =>
          navigate(nodePath(root, 'notes') + '?view=timeline&event=' + encodeURIComponent(note.eventId)) });
      }
      setText('');
    } catch (error) {
      showNotice('Not saved: ' + describeError(error) + ' · your text is still in the box');
    } finally { setBusy(false); }
  };
  const attach = async (file: File | undefined) => {
    if (!file || busy) return;
    if (!file.size || file.size > MAX_UPLOAD_BYTES) { showNotice('Files must be between 1 byte and 100 MB.'); return; }
    setBusy(true);
    try {
      const result = await uploadMaterialFile(file, targetId, { operationId: crypto.randomUUID() });
      if (result.node) afterWrite(result.node);
      if (!result.associated) {
        const owner = await get<NodeDTO>('node', { id: targetId });
        const saved = await post<NodeResult>('material-add', { id: targetId, baseRevision: owner.revision, type: 'file', fileId: result.id, title: result.name });
        afterWrite(saved.node);
      }
      invalidate('materials-v3:');
      showNotice(`File added to ${targetLabel}`, { label: 'Open', run: () =>
        navigate(nodePath(root, 'materials') + '?preview=' + encodeURIComponent(result.id)) });
    } catch (error) {
      showNotice(error instanceof ApiError && error.status === 409
        ? 'A file with this name already exists. Add it from the Library to choose a new name.'
        : 'File not added: ' + describeError(error));
    } finally { setBusy(false); if (fileInput.current) fileInput.current.value = ''; }
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isComposing(event.nativeEvent)) { event.preventDefault(); void save(); }
  };
  const onDrop = (event: DragEvent) => { event.preventDefault(); setOver(false); void attach(event.dataTransfer.files?.[0]); };
  const isTask = /^\/t(ask)?\s/i.test(text);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const toggleTask = () => {
    setText((value) => (/^\/t(ask)?\s/i.test(value) ? value.replace(/^\/t(ask)?\s+/i, '') : '/t ' + value));
    window.setTimeout(() => textArea.current?.focus(), 0);
  };
  return <div className={'page-composer' + (over ? ' is-over' : '') + (text.trim() ? ' has-text' : '') + (isTask ? ' is-task' : '')} aria-busy={busy}
    onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setOver(true); } }}
    onDragLeave={() => setOver(false)} onDrop={onDrop}>
    <span className="page-composer-icon" aria-hidden="true"><Icon name={isTask ? 'tasks' : 'edit'} size={18}/></span>
    <textarea ref={textArea} rows={1} value={text} aria-label={'Write to ' + targetLabel} disabled={busy}
      placeholder={placeholder ?? (over ? 'Drop to attach the file' : 'Capture a note, a task (/t) or drop a file…')}
      onChange={(event) => setText(event.target.value)} onKeyDown={onKey}/>
    <div className="page-composer-bar">
      <button type="button" className={isTask ? 'page-composer-chip is-on' : 'page-composer-chip'} aria-pressed={isTask}
        title="Save as a task (/t)" disabled={busy} onClick={toggleTask}><Icon name="tasks" size={14}/> Task</button>
      <button type="button" className="page-composer-chip" aria-label="Attach a file" title="Attach a file (or drop it here)"
        disabled={busy} onClick={() => fileInput.current?.click()}><Icon name="paperclip" size={14}/> File</button>
      <span className="page-composer-to" title="Saved to">to {targetLabel}</span>
      <button type="button" className="btn btn-primary page-composer-save" disabled={busy || !text.trim()}
        onClick={() => void save()}>{busy ? 'Saving…' : isTask ? 'Add task' : 'Save'} <kbd>↵</kbd></button>
    </div>
    <input ref={fileInput} type="file" className="visually-hidden" aria-label={'Attach a file to ' + targetLabel}
      onChange={(event) => void attach(event.target.files?.[0])}/>
  </div>;
}

/** Shown only when something needs attention: overdue or blocked open tasks. */
export function NeedsYou({ tasks }: { tasks: readonly TaskRow[] }) {
  const today = localToday();
  const overdue = tasks.filter((t) => isOverdue(t.dueDate, t.status, today)).length;
  const blocked = tasks.filter((t) => t.status === 'Blocked').length;
  if (!overdue && !blocked) return null;
  return <div className="needs-you" role="status"><strong>Needs you:</strong>
    {overdue ? <span>{overdue} overdue</span> : null}{overdue && blocked ? <span aria-hidden="true">·</span> : null}
    {blocked ? <span>{blocked} blocked</span> : null}</div>;
}

const STATUS_PILL: Record<string, string> = { Blocked: 'is-blocked', Waiting: 'is-waiting', 'In Progress': 'is-progress' };
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "2026-11-30" → "Nov 30" (adds the year when it is not the current one). */
export function shortDay(day: string | null | undefined, today = localToday()): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(day ?? '');
  if (!m) return '';
  const label = `${MONTHS[Number(m[2]) - 1] ?? m[2]} ${Number(m[3])}`;
  return m[1] === today.slice(0, 4) ? label : `${label}, ${m[1]}`;
}

/** Tasks open on their L2 page (Outline) with the L3 selected; a task directly under L1 is its own page. */
export function taskOpenUrl(task: Pick<TaskRow, 'id' | 'path'>): string {
  const l2 = task.path[1];
  if (!l2) return nodePath(task.id);
  return nodePath(l2.id, 'overview') + '?task=' + encodeURIComponent(task.path[2]?.id ?? task.id);
}

/** A task line: complete checkbox (one click + Undo), title, optional context tag, status pill, due date. */
export function TaskLine({ task, context, selected, onOpen }: { task: TaskRow; context?: string | null; selected?: boolean; onOpen: (task: TaskRow) => void }) {
  const { confirm, dialog } = useConfirmDone();
  const [busy, setBusy] = useState(false);
  const overdue = isOverdue(task.dueDate, task.status, localToday());
  const done = task.status === 'Done';
  const toggle = async () => {
    if (busy) return;
    setBusy(true);
    try {
      if (done) { await updateNode(task.id, task.revision, { status: 'In Progress' }); return; }
      if (task.openChildCount > 0 && !(await confirm(task.openChildCount))) return;
      await updateNode(task.id, task.revision, { status: 'Done' });
      offerUndoDone(task.id, task.title, task.status);
    } catch (error) { showNotice('Not saved: ' + describeError(error)); }
    finally { setBusy(false); }
  };
  return <div className={'task-line' + (selected ? ' is-selected' : '') + (done ? ' is-done' : '')} data-task-id={task.id}>
    <input type="checkbox" className="task-line-check" checked={done} disabled={busy}
      aria-label={(done ? 'Reopen ' : 'Complete ') + task.title} onChange={() => void toggle()}/>
    <button type="button" className="task-line-title" onClick={() => onOpen(task)} aria-current={selected ? 'true' : undefined}>{task.title}</button>
    {context ? <span className="task-line-context">{context}</span> : null}
    {STATUS_PILL[task.status] ? <span className={'task-line-status ' + STATUS_PILL[task.status]}>{task.status}</span> : null}
    <time className={overdue ? 'task-line-due is-overdue' : 'task-line-due'} dateTime={task.dueDate ?? undefined}
      title={task.dueDate ? (overdue ? 'Overdue · ' : 'Due ') + task.dueDate : undefined}>{shortDay(task.dueDate)}</time>
    {dialog}
  </div>;
}

interface RecentItem { key: string; kind: 'note' | 'page' | 'file'; title: string; where?: string; date: string; open: () => void }

/** Latest notes, pages and files across an item and its sub-items, newest first. */
export function RecentList({ nodeId, rootId, limit = 6 }: { nodeId: string; rootId: string; limit?: number }) {
  const events = useQuery<{ items: { eventId: string; title: string; date: string; sourcePath: { id: string; title: string }[] }[] }>(
    'notebook-v36-recent:' + nodeId, (signal) => get('notebook-v36-events', { id: rootId, scope: 'descendants', under: nodeId === rootId ? undefined : nodeId, limit }, { signal }));
  const pages = useQuery<{ items: { id: string; title: string; updated_at: string; ownerTitle?: string }[] }>(
    'notebook-pages:recent:' + nodeId, (signal) => get('notebook-pages', { id: nodeId, sort: 'updated', limit }, { signal }));
  const files = useQuery<MaterialsView>('materials-v3:recent:' + rootId + ':' + nodeId, (signal) =>
    get('materials-v3', { id: rootId, scope: 'project', source: nodeId === rootId ? '' : 'tree:' + nodeId, sort: 'created', limit }, { signal }));
  const notes = nodePath(rootId, 'notes'), library = nodePath(rootId, 'materials');
  const items: RecentItem[] = [
    ...(events.data?.items ?? []).map((e) => ({ key: 'e' + e.eventId, kind: 'note' as const, title: e.title, where: e.sourcePath.at(-1)?.title, date: e.date,
      open: () => navigate(notes + '?view=timeline&event=' + encodeURIComponent(e.eventId)) })),
    ...(pages.data?.items ?? []).map((p) => ({ key: 'p' + p.id, kind: 'page' as const, title: p.title, where: p.ownerTitle, date: p.updated_at.slice(0, 10),
      open: () => navigate(notes + '?page=' + encodeURIComponent(p.id)) })),
    ...[...(files.data?.items ?? []), ...(files.data?.descendants ?? [])].map((f) => ({ key: 'f' + f.id, kind: 'file' as const,
      title: f.displayName ?? f.title, where: f.sourceTitle, date: String(f.createdAt ?? '').slice(0, 10),
      open: () => navigate(library + '?preview=' + encodeURIComponent(f.fileId ?? f.id)) })),
  ].sort((a, b) => b.date.localeCompare(a.date)).slice(0, limit);
  const loading = !events.data && !pages.data && !files.data;
  return <ul className="recent-list">
    {items.map((item) => <li key={item.key}><button type="button" onClick={item.open}>
      <Icon name={item.kind === 'file' ? 'paperclip' : item.kind === 'note' ? 'history' : 'list'} size={14}/>
      <span className="recent-title">{item.title}</span>
      <small>{[item.where, item.date].filter(Boolean).join(' · ')}</small>
    </button></li>)}
    {!loading && !items.length ? <li className="muted recent-empty">Nothing yet. Write the first note above.</li> : null}
  </ul>;
}
