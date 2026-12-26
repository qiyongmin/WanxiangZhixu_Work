// V3.9 page building blocks shared by the L1 Briefing and the L2 Outline pages.
import { useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import { ApiError, get, post } from '../../lib/api';
import { captureNote, captureTask, commandSuggestions, extractHashTarget, hashCandidates, hashToken, parseCapture, rootOf, splitCapture, taskParentFor } from '../../lib/capture';
import { isOverdue, localToday } from '../../lib/dates';
import { describeError } from '../../lib/errors';
import { MAX_UPLOAD_BYTES, uploadMaterialFile } from '../../lib/fileHub';
import { isComposing } from '../../lib/keyboard';
import { afterWrite } from '../../lib/nodeData';
import { showNotice } from '../../lib/notice';
import { invalidate, useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { offerUndoDone, updateNode } from '../../lib/taskWrite';
import type { MaterialsView, NodeDTO, NodeResult, TaskRow, TreeNode, TreeView } from '../../lib/types';
import { Icon } from '../icons';
import { useConfirmDone } from '../tasks/useTaskMover';

const escapeHtml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const paragraphs = (text: string) => text.split('\n').map((line) => '<p>' + (escapeHtml(line) || '<br>') + '</p>').join('');
const STREAM_PARENTS = new Set(['initiative', 'knowledge_collection', 'topic']);
/** "CC-AXIS › ITSAC Assessment" for an item (its ancestors only). */
function pathLabel(view: TreeView | undefined, id: string): string {
  const byId = new Map((view?.nodes ?? []).map((n) => [n.id, n] as const));
  const parts: string[] = [];
  let n = byId.get(byId.get(id)?.parentId ?? '');
  while (n && parts.length < 4) { parts.unshift(n.title); n = n.parentId ? byId.get(n.parentId) : undefined; }
  return parts.join(' › ');
}
interface SectionRow { id: string; role?: string | null; autoFor?: string | null; title: string }

/**
 * One box on every L1/L2 page. Plain text + Enter is a Journal note; "/t" a task, "/w" a workstream,
 * "/e" "/m" "/d" "/ms" Journal events, "/p" a Notes page. "@fri" sets a date, "!high" a task priority.
 * Dropping (or attaching) a file links it to the target. Shift+Enter adds a line.
 */
export function PageComposer({ targetId, targetLabel, placeholder, anyProject = false, onSaved, leading }: {
  targetId: string; targetLabel: string; placeholder?: string;
  /** "#name" may pick an item in any project (Cockpit); otherwise only inside this item's project. */
  anyProject?: boolean; onSaved?: (targetId: string) => void; leading?: ReactNode;
}) {
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const [focused, setFocused] = useState(false);
  const [pick, setPick] = useState(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const textArea = useRef<HTMLTextAreaElement>(null);
  const homeRoot = rootOf(tree.data, targetId);
  const today = localToday();
  const raw = parseCapture(text, today);
  // "#ITSAC" sends this capture to another item of the project (or of any project on the Cockpit).
  const hash = raw.kind === 'workstream' ? null : extractHashTarget(raw.text, tree.data, anyProject ? null : homeRoot);
  const parsed = hash ? { ...raw, text: hash.text } : raw;
  const target = hash?.node ?? tree.data?.nodes.find((n) => n.id === targetId);
  const tId = target?.id ?? targetId;
  const tLabel = hash ? hash.node.title : targetLabel;
  const root = rootOf(tree.data, tId);
  const rootNode = tree.data?.nodes.find((n) => n.id === root);
  const taskParent = target ? taskParentFor(target, tree.data) : undefined;
  const streamKind = rootNode?.kind === 'topic' ? 'campaign' : 'workstream';
  const streamLabel = streamKind === 'campaign' ? 'Campaign' : 'Workstream';
  const suggestions = commandSuggestions(text);
  const hashTyped = /(?:^|\s)#([^\s#]*)$/.exec(text);
  const hashList = !suggestions.length && hashTyped ? hashCandidates(tree.data, anyProject ? null : homeRoot, hashTyped[1]!) : [];
  const menuOpen = focused && (suggestions.length > 0 || hashList.length > 0);
  const menuSize = suggestions.length || hashList.length;
  const preview = !text.trim() ? '' : parsed.kind === 'task' ? `Task in ${taskParent?.title ?? tLabel}${parsed.date ? ' · due ' + shortDay(parsed.date) : ''}${parsed.priority ? ' · ' + parsed.priority : ''}`
    : parsed.kind === 'workstream' ? `New ${streamLabel.toLowerCase()} in ${rootNode?.title ?? 'this project'}`
    : parsed.kind === 'event' ? `${parsed.command?.label ?? 'Event'} in the Journal · ${shortDay(parsed.date ?? today)}`
    : parsed.kind === 'page' ? `New page in Notes · ${tLabel}`
    : `Note in the Journal · ${tLabel}${parsed.date && parsed.date !== today ? ' · ' + shortDay(parsed.date) : ''}`;
  const saveLabel = parsed.kind === 'task' ? 'Add task' : parsed.kind === 'workstream' ? 'Add ' + streamLabel.toLowerCase()
    : parsed.kind === 'event' ? 'Add ' + (parsed.command?.label ?? 'event').toLowerCase() : parsed.kind === 'page' ? 'Add page' : 'Save';
  const journalOpen = (eventId: string) => () => navigate(nodePath(root, 'journal') + '?event=' + encodeURIComponent(eventId));
  const save = async () => {
    const value = text.trim();
    if (!value || busy) return;
    if (!parsed.text) { showNotice(`Write something after ${parsed.command?.cmd ?? 'the command'}`); return; }
    setBusy(true);
    try {
      if (parsed.kind === 'task') {
        if (!taskParent) throw new Error('This item cannot hold tasks');
        const created = await captureTask(taskParent.id, parsed.text, { dueDate: parsed.date ?? undefined, priority: parsed.priority ?? undefined });
        showNotice(`Task added to ${taskParent.title}`, { label: 'Open', run: () => navigate(nodePath(created.node.id)) });
      } else if (parsed.kind === 'workstream') {
        if (!rootNode || !STREAM_PARENTS.has(rootNode.kind)) throw new Error('This project cannot hold workstreams');
        const { title, rest } = splitCapture(parsed.text);
        const created = await post<NodeResult>('node-create', { kind: streamKind, parentId: rootNode.id, title, ...(rest ? { description: rest.slice(0, 10000) } : {}) });
        afterWrite(created.node);
        invalidate('tree');
        showNotice(`${streamLabel} added to ${rootNode.title}`, { label: 'Open', run: () => navigate(nodePath(created.node.id)) });
      } else if (parsed.kind === 'page') {
        const { title } = splitCapture(parsed.text);
        const list = (await get<{ sections: SectionRow[] }>('notebook-sections', { id: root })).sections;
        const owner = target?.depth === 3 ? target.parentId : tId;
        const section = (target && target.depth > 1 ? list.find((x) => x.autoFor === owner) : undefined)
          ?? list.find((x) => x.role !== 'journal' && !x.autoFor);
        const created = await post<{ page?: { id: string; section_id: string } }>('notebook-page-create',
          { id: root, ...(section ? { sectionId: section.id } : {}), title, html: paragraphs(parsed.text) });
        invalidate('notebook-pages:'); invalidate('notebook-sections:');
        const page = created.page;
        showNotice(`Page added to Notes`, page ? { label: 'Open', run: () =>
          navigate(nodePath(root, 'notes') + '?section=' + encodeURIComponent(page.section_id) + '&page=' + encodeURIComponent(page.id)) } : undefined);
      } else {
        const note = await captureNote(tId, parsed.text, { kind: parsed.eventKind, eventDate: parsed.date ?? undefined });
        invalidate('notebook-pages:');
        showNotice(parsed.kind === 'event' ? `${parsed.command?.label ?? 'Event'} added to the Journal` : `Noted in ${tLabel}`,
          { label: 'Open', run: journalOpen(note.eventId) });
      }
      setText('');
      onSaved?.(parsed.kind === 'workstream' ? root : tId);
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
        navigate(nodePath(homeRoot, 'materials') + '?preview=' + encodeURIComponent(result.id)) });
    } catch (error) {
      showNotice(error instanceof ApiError && error.status === 409
        ? 'A file with this name already exists. Add it from the Library to choose a new name.'
        : 'File not added: ' + describeError(error));
    } finally { setBusy(false); if (fileInput.current) fileInput.current.value = ''; }
  };
  const applyHash = (n: TreeNode) => {
    setText((value) => value.replace(/(^|\s)#[^\s#]*$/, (_m, lead: string) => lead + hashToken(n.title) + ' '));
    setPick(0);
    window.setTimeout(() => textArea.current?.focus(), 0);
  };
  const applyCommand = (cmd: string) => {
    setText((value) => cmd + ' ' + value.replace(/^\/[a-z]*\s*/i, ''));
    setPick(0);
    window.setTimeout(() => textArea.current?.focus(), 0);
  };
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (menuOpen && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
      event.preventDefault();
      setPick((i) => (i + (event.key === 'ArrowDown' ? 1 : menuSize - 1)) % menuSize);
      return;
    }
    if (menuOpen && (event.key === 'Tab' || (event.key === 'Enter' && !event.shiftKey))) {
      event.preventDefault();
      if (suggestions.length) applyCommand(suggestions[Math.min(pick, suggestions.length - 1)]!.cmd);
      else applyHash(hashList[Math.min(pick, hashList.length - 1)]!);
      return;
    }
    if (event.key === 'Escape' && menuOpen) { event.preventDefault(); setText(''); return; }
    if (event.key === 'Enter' && !event.shiftKey && !isComposing(event.nativeEvent)) { event.preventDefault(); void save(); }
  };
  const onDrop = (event: DragEvent) => { event.preventDefault(); setOver(false); void attach(event.dataTransfer.files?.[0]); };
  const isTask = parsed.kind === 'task';
  const toggleTask = () => {
    setText((value) => (/^\/t(ask)?(\s|$)/i.test(value) ? value.replace(/^\/t(ask)?\s*/i, '') : '/t ' + value));
    window.setTimeout(() => textArea.current?.focus(), 0);
  };
  const icon = parsed.kind === 'task' ? 'tasks' : parsed.kind === 'workstream' ? 'blocks' : parsed.kind === 'event' ? 'history' : parsed.kind === 'page' ? 'file-text' : 'edit';
  return <div className={'page-composer' + (over ? ' is-over' : '') + (text.trim() ? ' has-text' : '') + (isTask ? ' is-task' : '') + ' is-' + parsed.kind} aria-busy={busy}
    onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setOver(true); } }}
    onDragLeave={() => setOver(false)} onDrop={onDrop}>
    <span className="page-composer-icon" aria-hidden="true"><Icon name={icon} size={18}/></span>
    {leading ? <div className="page-composer-leading">{leading}</div> : null}
    <textarea ref={textArea} rows={1} value={text} aria-label={'Write to ' + targetLabel} disabled={busy}
      aria-autocomplete="list" aria-expanded={menuOpen} aria-controls={menuOpen ? 'composer-commands-' + targetId : undefined}
      placeholder={placeholder ?? (over ? 'Drop to attach the file' : 'Write a note… or type / for task, workstream, event, page')}
      onChange={(event) => { setText(event.target.value); setPick(0); }} onKeyDown={onKey}
      onFocus={() => setFocused(true)} onBlur={() => window.setTimeout(() => setFocused(false), 120)}/>
    {menuOpen ? <ul className="page-composer-menu" role="listbox" id={'composer-commands-' + targetId} aria-label="Commands">
      {suggestions.map((c, i) => <li key={c.cmd} role="option" aria-selected={i === pick}>
        <button type="button" tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => applyCommand(c.cmd)}>
          <kbd>{c.cmd}</kbd><strong>{c.kind === 'workstream' ? streamLabel : c.label}</strong><span>{c.hint}</span></button></li>)}
      {hashList.map((n, i) => <li key={n.id} role="option" aria-selected={i === pick}>
        <button type="button" tabIndex={-1} onMouseDown={(event) => event.preventDefault()} onClick={() => applyHash(n)}>
          <kbd>L{n.depth}</kbd><strong>{n.title}</strong><span>{pathLabel(tree.data, n.id)}</span></button></li>)}
    </ul> : null}
    {text.trim() && !menuOpen ? <p className="page-composer-preview" role="status"><Icon name="chevron-right" size={12}/> {preview}</p> : null}
    <div className="page-composer-bar">
      <button type="button" className={isTask ? 'page-composer-chip is-on' : 'page-composer-chip'} aria-pressed={isTask}
        title="Save as a task (/t)" disabled={busy} onClick={toggleTask}><Icon name="tasks" size={14}/> Task</button>
      <button type="button" className="page-composer-chip" aria-label="Attach a file" title="Attach a file (or drop it here)"
        disabled={busy} onClick={() => fileInput.current?.click()}><Icon name="paperclip" size={14}/> File</button>
      {focused || text ? <span className="page-composer-help" aria-label="Commands">
        <span><kbd>↵</kbd> note</span><span><kbd>/t</kbd> task</span><span><kbd>/w</kbd> {streamLabel.toLowerCase()}</span>
        <span><kbd>/e</kbd> event</span><span><kbd>/m</kbd> meeting</span><span><kbd>/d</kbd> decision</span><span><kbd>/p</kbd> page</span>
        <span><kbd>#name</kbd> where</span><span><kbd>@fri</kbd> date</span><span><kbd>!high</kbd> priority</span></span>
        : <span className="page-composer-to" title="Saved to">to {tLabel}</span>}
      <button type="button" className="btn btn-primary page-composer-save" disabled={busy || !text.trim()}
        onClick={() => void save()}>{busy ? 'Saving…' : saveLabel} <kbd>↵</kbd></button>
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
      open: () => navigate(nodePath(rootId, 'journal') + '?event=' + encodeURIComponent(e.eventId)) })),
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
