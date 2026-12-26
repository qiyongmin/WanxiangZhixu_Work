// L2 page (V3.8/V3.9): compact Notes / Materials boxes and the task description editor.
// Everything lives in the L1 project Notebook and Library; these boxes only show
// the latest entries for one item (and its sub-items) and jump there pre-filtered.
import { useCallback, useEffect, useRef, useState } from 'react';
import { get } from '../../lib/api';
import { notifyDraftChange, registerEditor } from '../../lib/draftGuard';
import { describeError } from '../../lib/errors';
import { isConflict } from '../../lib/nodeData';
import { updateNode } from '../../lib/taskWrite';
import { openCapture } from '../../lib/capture';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import type { MaterialsView, NodeDTO } from '../../lib/types';
import { Icon } from '../icons';

interface PageRow { id: string; title: string; owner_id: string; updated_at: string; ownerTitle?: string; ownerDepth?: number; timelineDate?: string | null }
interface EventRow { eventId: string; title: string; date: string; sourcePath: { id: string; title: string }[] }

export const rootIdOf = (node: Pick<NodeDTO, 'id' | 'path'>): string => node.path[0]?.id ?? node.id;

function levelTag(depth: number | undefined, title: string | undefined) {
  return depth && title ? <span className="item-box-tag">{'L' + depth + ' · ' + title}</span> : null;
}

/** Latest notes (Journal events + pages) for an item and everything below it. */
export function ItemNotesBox({ nodeId, rootId, limit = 5, compact = false, hideAdd = false, title = 'Notes' }: { nodeId: string; rootId: string; limit?: number; compact?: boolean; hideAdd?: boolean; title?: string }) {
  const pages = useQuery<{ items: PageRow[]; total: number }>('notebook-pages:box:' + nodeId + ':' + limit,
    (signal) => get('notebook-pages', { id: nodeId, sort: 'updated', limit }, { signal }));
  const events = useQuery<{ items: EventRow[]; total: number }>('notebook-v36-box:' + nodeId + ':' + limit,
    (signal) => get('notebook-v36-events', { id: rootId, scope: 'descendants', under: nodeId, limit: Math.min(limit, 4) }, { signal }));
  const total = (pages.data?.total ?? 0) + (events.data?.total ?? 0);
  const notes = nodePath(rootId, 'notes');
  return <section className={compact ? 'item-box is-compact' : 'item-box'} aria-label="Notes">
    <header>
      <h3>{title} <span className="muted">({total})</span></h3>
      {hideAdd ? null : <button type="button" className="btn item-box-add" onClick={() => openCapture(nodeId)}><Icon name="plus" size={14}/> Note</button>}
      <button type="button" className="item-box-open is-notes" onClick={() => navigate(notes + '?source=' + encodeURIComponent(nodeId))}>
        <Icon name="note" size={15}/><span>Open in notebook</span><Icon name="chevron-right" size={15}/></button>
      <button type="button" className="item-box-open is-journal" onClick={() => navigate(nodePath(rootId, 'journal') + '?source=' + encodeURIComponent(nodeId))}>
        <Icon name="history" size={15}/><span>Open in journal</span><Icon name="chevron-right" size={15}/></button>
    </header>
    <ul>
      {(events.data?.items ?? []).map((event) => <li key={event.eventId}>
        <button type="button" onClick={() => navigate(nodePath(rootId, 'journal') + '?event=' + encodeURIComponent(event.eventId))}>
          <Icon name="history" size={13}/> <span className="item-box-title">{event.title}</span>
          {event.sourcePath.at(-1)?.id !== nodeId ? levelTag(event.sourcePath.length, event.sourcePath.at(-1)?.title) : null}
          <time>{event.date}</time>
        </button></li>)}
      {(pages.data?.items ?? []).map((page) => <li key={page.id}>
        <button type="button" onClick={() => navigate(notes + '?page=' + encodeURIComponent(page.id))}>
          <Icon name="list" size={13}/> <span className="item-box-title">{page.title}</span>
          {levelTag(page.ownerDepth, page.ownerTitle)}
          <time>{page.timelineDate ?? page.updated_at.slice(0, 10)}</time>
        </button></li>)}
      {pages.data && events.data && !total ? <li className="muted item-box-empty">No notes yet.</li> : null}
    </ul>
  </section>;
}

/** Files linked to an item and everything below it, from the L1 project Library. */
export function ItemMaterialsBox({ nodeId, rootId, limit = 8, compact = false, hideAdd = false }: { nodeId: string; rootId: string; limit?: number; compact?: boolean; hideAdd?: boolean }) {
  const query = useQuery<MaterialsView>('materials-v3:box:' + rootId + ':' + nodeId + ':' + limit,
    (signal) => get('materials-v3', { id: rootId, scope: 'project', source: 'tree:' + nodeId, limit }, { signal }));
  const items = [...(query.data?.items ?? []), ...(query.data?.descendants ?? [])];
  const refs = [...(query.data?.fileHubRefs ?? []), ...(query.data?.descendantFileHubRefs ?? [])];
  const library = nodePath(rootId, 'materials');
  const open = (id: string | null | undefined) => navigate(id ? library + '?preview=' + encodeURIComponent(id) : library + '?level=' + encodeURIComponent(nodeId));
  return <section className={compact ? 'item-box is-compact' : 'item-box'} aria-label="Materials">
    <header>
      <h3>Materials <span className="muted">({query.data?.total ?? 0})</span></h3>
      {hideAdd ? null : <button type="button" className="btn item-box-add" onClick={() => navigate(library + '?level=' + encodeURIComponent(nodeId))}><Icon name="plus" size={14}/> File</button>}
      <button type="button" className="item-box-open is-library" onClick={() => open(null)}>
        <Icon name="folder" size={15}/><span>Open in library</span><Icon name="chevron-right" size={15}/></button>
    </header>
    <ul>
      {items.map((item) => <li key={item.id}><button type="button" onClick={() => open(item.fileId ?? item.id)}>
        <Icon name="paperclip" size={13}/> <span className="item-box-title">{item.displayName ?? item.title}</span>
        {item.sourceNodeId !== nodeId ? levelTag(item.sourceLevel, item.sourceTitle) : null}
      </button></li>)}
      {refs.map((ref) => <li key={ref.fileId + (ref.sourceNodeId ?? '')}><button type="button" onClick={() => open(ref.fileId)}>
        <Icon name="paperclip" size={13}/> <span className="item-box-title">{ref.name}</span>
        {ref.sourceNodeId && ref.sourceNodeId !== nodeId ? levelTag(ref.sourceLevel, ref.sourceTitle) : null}
      </button></li>)}
      {query.data && !items.length && !refs.length ? <li className="muted item-box-empty">No files yet.</li> : null}
    </ul>
  </section>;
}

/** Plain-text Task description, edited in place and saved automatically (one Revision per save). */
export function TaskDescription({ node, placeholder = 'What is this task about? Notes, links, next steps…', label = 'Task description', className = 'task-doc-description' }:
  { node: NodeDTO; placeholder?: string; label?: string; className?: string }) {
  const [text, setText] = useState(node.description ?? '');
  const [state, setState] = useState<'idle' | 'saving' | 'saved' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const dirty = useRef(false);
  const latest = useRef(node);
  const textRef = useRef(text);
  textRef.current = text;
  useEffect(() => {
    latest.current = node;
    if (!dirty.current) setText(node.description ?? '');
  }, [node]);
  const save = useCallback(async () => {
    if (!dirty.current) return true;
    const value = textRef.current;
    setState('saving');
    try {
      const result = await updateNode(latest.current.id, latest.current.revision, { description: value });
      latest.current = result.node;
      if (textRef.current === value) dirty.current = false;
      notifyDraftChange();
      setState('saved'); setMessage('');
      return true;
    } catch (error) {
      setState('error');
      setMessage(isConflict(error) ? 'Changed elsewhere. Copy your text, then reload the page.' : describeError(error));
      return false;
    }
  }, []);
  useEffect(() => registerEditor('task-description:' + node.id, {
    dirty: () => dirty.current, save, discard: () => { dirty.current = false; },
  }), [node.id, save]);
  useEffect(() => {
    if (!dirty.current || state === 'error') return undefined;
    const timer = window.setTimeout(() => void save(), 1200);
    return () => window.clearTimeout(timer);
  }, [text, save, state]);
  return <section className={className} aria-label={label}>
    <textarea value={text} placeholder={placeholder} rows={1}
      aria-label={label} disabled={Boolean(node.archivedAt)}
      onChange={(event) => { dirty.current = true; notifyDraftChange(); setText(event.target.value); if (state === 'error') setState('idle'); }}
      onBlur={() => void save()}/>
    <span className={state === 'error' ? 'error-text task-doc-status' : 'muted task-doc-status'} role="status">
      {state === 'saving' ? 'Saving…' : state === 'saved' ? 'Saved' : state === 'error' ? message : ''}</span>
  </section>;
}


