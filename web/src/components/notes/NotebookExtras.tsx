// V3.10 Quiet-style Notes: Section cards, sub-pages, "Linked from", Ctrl+J search and revision diff.
import { useEffect, useMemo, useRef, useState } from 'react';
import { get } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import { Icon } from '../icons';
import { ModalDialog } from '../ModalDialog';

export interface TreePage {
  id: string; owner_id: string; section_id: string; title: string; position: number; revision: number;
  updated_at: string; parentId: string | null; ownerTitle?: string; ownerDepth?: number;
}
export interface CardPage {
  id: string; owner_id: string; section_id: string; title: string; updated_at: string; revision: number;
  excerpt: string; childCount: number; ownerTitle?: string; ownerDepth?: number;
}

/** Children per parent (``''`` = top level) for each Section, in page order. */
export function buildTree(items: readonly TreePage[]): Map<string, Map<string, TreePage[]>> {
  const bySection = new Map<string, Map<string, TreePage[]>>();
  const sorted = [...items].sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
  for (const page of sorted) {
    const section = bySection.get(page.section_id) ?? new Map<string, TreePage[]>();
    const key = page.parentId ?? '';
    section.set(key, [...(section.get(key) ?? []), page]);
    bySection.set(page.section_id, section);
  }
  return bySection;
}

/** Ancestors of a page, nearest last. */
export function ancestorsOf(items: readonly TreePage[], pageId: string | null): TreePage[] {
  const byId = new Map(items.map((p) => [p.id, p]));
  const out: TreePage[] = [];
  const seen = new Set<string>();
  let cursor = pageId ? byId.get(pageId) : undefined;
  while (cursor?.parentId && !seen.has(cursor.parentId)) {
    seen.add(cursor.parentId);
    const parent = byId.get(cursor.parentId);
    if (!parent) break;
    out.unshift(parent);
    cursor = parent;
  }
  return out;
}

const dateOf = (value: string) => value.slice(0, 10);
const levelTag = (page: { ownerTitle?: string; ownerDepth?: number }) =>
  page.ownerTitle ? <span className="nq-level">{'L' + (page.ownerDepth ?? '') + ' · ' + page.ownerTitle}</span> : null;

/** Pages of a Section (or the sub-pages of a page) as cards with a short preview. */
export function PageCards({ nodeId, sectionId, parentId, onOpen, onNew, title, empty }: {
  nodeId: string; sectionId?: string; parentId?: string; onOpen: (page: CardPage) => void;
  onNew?: () => void; title?: string; empty?: string;
}) {
  const query = useQuery<{ items: CardPage[] }>('notebook-pages:cards:' + nodeId + ':' + (parentId ?? sectionId ?? ''),
    (signal) => get('notebook-v39-cards', { id: nodeId, section: parentId ? undefined : sectionId, parent: parentId }, { signal }),
    { enabled: Boolean(sectionId || parentId) });
  const items = query.data?.items ?? [];
  if (parentId && !items.length) return null;
  return <section className={parentId ? 'nq-cards is-subpages' : 'nq-cards'} aria-label={title ?? 'Pages'}>
    {title ? <header><h3>{title} <span className="muted">{items.length || ''}</span></h3>
      {onNew ? <button type="button" className="btn nq-new-page" onClick={onNew}><Icon name="plus" size={14}/> New page</button> : null}
    </header> : null}
    {query.status === 'error' ? <p role="alert" className="notebook-error">Pages could not be loaded: {describeError(query.error)}</p> : null}
    {!query.data && query.status !== 'error' ? <p className="muted" role="status">Loading pages…</p> : null}
    <div className="nq-card-grid">
      {items.map((page) => <button type="button" key={page.id} className="nq-card" data-page-id={page.id} onClick={() => onOpen(page)}>
        <strong>{page.title}</strong>
        <small className="nq-card-meta">{dateOf(page.updated_at)}{page.childCount ? ' · ' + page.childCount + ' sub-page' + (page.childCount > 1 ? 's' : '') : ''}</small>
        {page.excerpt ? <span className="nq-card-excerpt">{page.excerpt}</span> : <span className="nq-card-excerpt muted">Empty page</span>}
        {levelTag(page)}
      </button>)}
      {query.data && !items.length && !parentId ? <div className="nq-cards-empty">
        <p>{empty ?? 'No pages here yet.'}</p>
        {onNew ? <button type="button" className="btn btn-primary" onClick={onNew}><Icon name="edit" size={15}/> New page</button> : null}
      </div> : null}
    </div>
  </section>;
}

interface Backlink { id: string; title: string; owner_id: string; section_id: string; updated_at: string; ownerTitle?: string; eventId?: string | null; eventDate?: string | null }

/** Pages and Journal entries that link to this page or to a Work item. */
export function Backlinks({ nodeId, pageId, itemId, compact = false }: { nodeId: string; pageId?: string; itemId?: string; compact?: boolean }) {
  const query = useQuery<{ items: Backlink[] }>('notebook-pages:backlinks:' + nodeId + ':' + (pageId ?? itemId ?? ''),
    (signal) => get('notebook-v39-backlinks', { id: nodeId, page: pageId, node: itemId }, { signal }),
    { enabled: Boolean(pageId || itemId) });
  const items = query.data?.items ?? [];
  if (!items.length) return null;
  const open = (item: Backlink) => navigate(item.eventId
    ? nodePath(nodeId, 'journal') + '?event=' + encodeURIComponent(item.eventId) : nodePath(nodeId, 'notes') + '?page=' + encodeURIComponent(item.id));
  return <section className={compact ? 'nq-backlinks is-compact' : 'nq-backlinks'} aria-label="Linked from">
    <h3>{compact ? 'Mentioned in' : 'Linked from'} <span className="muted">{items.length}</span></h3>
    <ul>{items.map((item) => <li key={item.id}><button type="button" onClick={() => open(item)}>
      <Icon name={item.eventId ? 'history' : 'list'} size={13}/>
      <span>{item.title}</span>
      <small>{[item.eventId ? 'Journal' : null, item.ownerTitle, item.eventDate ?? dateOf(item.updated_at)].filter(Boolean).join(' · ')}</small>
    </button></li>)}</ul>
  </section>;
}

interface SearchHit { pageId: string; blockId?: string | null; title: string; snippet?: string; deepLink?: string; sourcePath?: { title: string }[]; eventId?: string }

/** Ctrl/Cmd+J: titles first, then full-text matches in this project. */
export function NoteSearch({ nodeId, onClose }: { nodeId: string; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [busy, setBusy] = useState(false);
  const [index, setIndex] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => { input.current?.focus(); }, []);
  useEffect(() => {
    const text = q.trim();
    if (!text) { setHits([]); return undefined; }
    let alive = true;
    setBusy(true);
    const timer = window.setTimeout(async () => {
      const [titles, full] = await Promise.allSettled([
        get<{ items: { id: string; title: string; sourcePath?: string[] }[]; scopeRootId?: string }>('notebook-v35-page-options', { id: nodeId, q: text }),
        get<{ items: SearchHit[] }>('notebook-v35-search', { id: nodeId, q: text }),
      ]);
      if (!alive) return;
      const seen = new Set<string>();
      const merged: SearchHit[] = [];
      if (titles.status === 'fulfilled') for (const t of titles.value.items.slice(0, 8)) {
        seen.add(t.id);
        merged.push({ pageId: t.id, title: t.title, sourcePath: (t.sourcePath ?? []).map((title) => ({ title })) });
      }
      if (full.status === 'fulfilled') for (const h of full.value.items) {
        const key = h.pageId + ':' + (h.blockId ?? '');
        if (seen.has(h.pageId) && !h.blockId) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        merged.push(h);
      }
      setHits(merged.slice(0, 30)); setIndex(0); setBusy(false);
    }, 160);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [q, nodeId]);
  const open = (hit: SearchHit) => {
    onClose();
    if (hit.deepLink) navigate(hit.deepLink.replace(/^\/app/, ''));
    else navigate(nodePath(nodeId, 'notes') + '?page=' + encodeURIComponent(hit.pageId));
  };
  return <ModalDialog portal label="Search notes" className="nq-search" onClose={onClose}>
    <label className="nq-search-box"><Icon name="search" size={16}/>
      <input ref={input} type="search" value={q} placeholder="Search pages and journal entries…" aria-label="Search notes"
        onChange={(event) => setQ(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown') { event.preventDefault(); setIndex((i) => Math.min(i + 1, hits.length - 1)); }
          else if (event.key === 'ArrowUp') { event.preventDefault(); setIndex((i) => Math.max(i - 1, 0)); }
          else if (event.key === 'Enter' && hits[index]) { event.preventDefault(); open(hits[index]!); }
        }}/>
      <kbd>Esc</kbd></label>
    <ul className="nq-search-results" role="listbox" aria-label="Results">
      {hits.map((hit, i) => <li key={hit.pageId + (hit.blockId ?? '') + i}>
        <button type="button" role="option" aria-selected={i === index} className={i === index ? 'is-active' : ''}
          onMouseEnter={() => setIndex(i)} onClick={() => open(hit)}>
          <strong>{hit.title}</strong>
          {hit.snippet ? <span className="nq-search-snippet">{hit.snippet}</span> : null}
          {hit.sourcePath?.length ? <small>{hit.sourcePath.map((p) => p.title).join(' / ')}</small> : null}
        </button></li>)}
      {q.trim() && !busy && !hits.length ? <li className="muted nq-search-empty">No matches.</li> : null}
      {!q.trim() ? <li className="muted nq-search-empty">Type to search titles and text in this project.</li> : null}
    </ul>
  </ModalDialog>;
}

type DiffLine = { kind: 'same' | 'add' | 'del'; text: string };
/** Line diff (LCS). Small enough for notes; very large pages fall back to "too large". */
export function diffLines(before: string, after: string, limit = 1500): DiffLine[] | null {
  const a = before.split('\n'), b = after.split('\n');
  if (a.length > limit || b.length > limit) return null;
  const n = a.length, m = b.length;
  const table: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--)
    table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const out: DiffLine[] = [];
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { out.push({ kind: 'same', text: a[i]! }); i++; j++; }
    else if (table[i + 1]![j]! >= table[i]![j + 1]!) out.push({ kind: 'del', text: a[i++]! });
    else out.push({ kind: 'add', text: b[j++]! });
  }
  while (i < n) out.push({ kind: 'del', text: a[i++]! });
  while (j < m) out.push({ kind: 'add', text: b[j++]! });
  return out;
}

interface HistoryDoc { revision: number; markdown: string; html: string; json: unknown | null; format: string }

/** What changed between a past revision and the current one, as text lines. */
export function RevisionDiff({ ownerId, pageId, revision, latest }: { ownerId: string; pageId: string; revision: number; latest: number }) {
  const old = useQuery<HistoryDoc>('notebook-v35-history:' + pageId + ':' + revision,
    (signal) => get('notebook-v35-history', { id: ownerId, page: pageId, revision }, { signal }));
  const now = useQuery<HistoryDoc>('notebook-v35-history:' + pageId + ':' + latest,
    (signal) => get('notebook-v35-history', { id: ownerId, page: pageId, revision: latest }, { signal }));
  const lines = useMemo(() => old.data && now.data ? diffLines(old.data.markdown, now.data.markdown) : undefined,
    [old.data, now.data]);
  if (old.status === 'error' || now.status === 'error') return <p className="notebook-error">Comparison unavailable: {describeError(old.error ?? now.error)}</p>;
  if (lines === undefined) return <p className="muted" role="status">Comparing…</p>;
  if (lines === null) return <p className="muted">This page is too long to compare line by line. Use the preview.</p>;
  const changed = lines.filter((l) => l.kind !== 'same').length;
  if (!changed) return <p className="muted">No text changes between revision {revision} and the current revision {latest}.</p>;
  return <div className="nq-diff" aria-label={'Changes from revision ' + revision + ' to ' + latest}>
    <p className="muted">Red: only in revision {revision}. Green: added since. Unchanged lines are folded.</p>
    <pre>{lines.map((line, i) => {
      if (line.kind === 'same') {
        const near = lines.slice(Math.max(0, i - 2), i + 3).some((l) => l.kind !== 'same');
        if (!near) return i > 0 && lines[i - 1]!.kind !== 'same' ? <span key={i} className="nq-diff-gap">⋯</span> : null;
      }
      return <span key={i} className={'nq-diff-' + line.kind}>{line.kind === 'add' ? '+ ' : line.kind === 'del' ? '− ' : '  '}{line.text || ' '}{'\n'}</span>;
    })}</pre>
  </div>;
}

/** Fetch one revision for restore (JSON for rich pages, HTML for legacy ones). */
export async function revisionForRestore(ownerId: string, pageId: string, revision: number): Promise<HistoryDoc & { title?: string }> {
  const doc = await get<HistoryDoc>('notebook-v35-history', { id: ownerId, page: pageId, revision });
  const meta = await get<{ title: string; html: string }>('notebook-page-revision', { page: pageId, revision });
  return { ...doc, title: meta.title, html: doc.html || meta.html };
}
