import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { describeError } from '../lib/errors';
import {
  addToInbox, CAPTURE_EVENT, captureNote, captureTargets, captureTask, noteUrl, rootOf, taskParentFor,
} from '../lib/capture';
import { hasOverlay, isComposing, isInputTarget } from '../lib/keyboard';
import { showNotice } from '../lib/notice';
import { useQuery } from '../lib/queryCache';
import { navigate, nodePath, useRoute } from '../lib/router';
import { get, post } from '../lib/api';
import { readJson, writeJson } from '../lib/storage';
import type { TreeView } from '../lib/types';
import { Icon } from './icons';
import { ModalDialog } from './ModalDialog';

type Mode = 'note' | 'task';
const INBOX = '';
const IMPORTED_KEY = 'capture-imported';
const isStringList = (value: unknown): string[] | undefined =>
  Array.isArray(value) && value.every((item) => typeof item === 'string') ? value as string[] : undefined;

/** One-time import of the old browser-only Quick Capture entries into the server Inbox (originals stay). */
async function importBrowserCaptures(): Promise<number> {
  if (typeof indexedDB === 'undefined') return 0;
  const listing = (indexedDB as IDBFactory & { databases?: () => Promise<{ name?: string }[]> }).databases;
  if (listing && !(await listing.call(indexedDB)).some((db) => db.name === 'kbw-focus-inbox')) return 0;
  const items = await new Promise<{ id: string; text: string; source: string; title: string }[]>((resolve) => {
    const request = indexedDB.open('kbw-focus-inbox', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('captures', { keyPath: 'id' });
    request.onerror = () => resolve([]);
    request.onsuccess = () => {
      const db = request.result;
      try {
        const all = db.transaction('captures', 'readonly').objectStore('captures').getAll();
        all.onsuccess = () => { resolve(all.result ?? []); db.close(); };
        all.onerror = () => { resolve([]); db.close(); };
      } catch { resolve([]); db.close(); }
    };
  });
  const done = new Set(readJson(IMPORTED_KEY, isStringList, []));
  let imported = 0;
  for (const item of items) {
    if (!item?.id || done.has(item.id) || !item.text?.trim()) continue;
    await post('inbox-add', {
      text: item.text, clientId: 'idb:' + item.id, sourcePath: item.source, sourceTitle: item.title,
      createdAt: item.id.slice(0, 24), origin: 'browser-import',
    });
    done.add(item.id);
    writeJson(IMPORTED_KEY, [...done]);
    imported++;
  }
  return imported;
}

/**
 * Capture (shortcut: C). One box for a note or a task. It defaults to the
 * page you are on; with no project in view it goes to the Inbox on Cockpit.
 */
export function FocusInbox() {
  const route = useRoute();
  const [open, setOpen] = useState(false);
  const [preset, setPreset] = useState<{ targetId: string; mode: Mode } | null>(null);
  useEffect(() => {
    const onPreset = (event: Event) => {
      const detail = (event as CustomEvent<{ targetId: string; mode: Mode }>).detail;
      if (detail?.targetId) { setPreset(detail); setOpen(true); }
    };
    window.addEventListener(CAPTURE_EVENT, onPreset);
    return () => window.removeEventListener(CAPTURE_EVENT, onPreset);
  }, []);
  useEffect(() => {
    void importBrowserCaptures().then((count) => {
      if (count) showNotice(`Moved ${count} earlier quick captures to the Cockpit Inbox`);
    }).catch(() => undefined);
  }, []);
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key.toLowerCase() !== 'c' || event.ctrlKey || event.metaKey || event.altKey) return;
      if (isComposing(event) || isInputTarget(event.target) || hasOverlay() || open) return;
      if (event.target instanceof HTMLElement && event.target.isContentEditable) return;
      event.preventDefault();
      setOpen(true);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open]);
  return <>
    <button type="button" className="btn toolbar-action" title="Capture a note or task (C)" aria-label="Capture"
      onClick={() => setOpen(true)}><Icon name="edit"/><span className="toolbar-action-label">Capture</span></button>
    {open ? <CaptureDialog contextId={preset?.targetId ?? (route.name === 'node' ? route.id : INBOX)} initialMode={preset?.mode ?? 'note'}
      onClose={() => { setOpen(false); setPreset(null); }}/> : null}
  </>;
}

function CaptureDialog({ contextId, initialMode, onClose }: { contextId: string; initialMode: Mode; onClose: () => void }) {
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const targets = useMemo(() => captureTargets(tree.data), [tree.data]);
  const [text, setText] = useState('');
  const [mode, setMode] = useState<Mode>(initialMode);
  const [target, setTarget] = useState(contextId);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  const known = target === INBOX || targets.some((item) => item.id === target);
  const chosen = targets.find((item) => item.id === target);
  const parent = mode === 'task' && chosen ? taskParentFor(chosen.node, tree.data) : undefined;

  const save = async (event?: FormEvent) => {
    event?.preventDefault();
    if (saving || !text.trim()) return;
    setSaving(true); setError('');
    try {
      if (!chosen) {
        await addToInbox(text, { contextId: contextId || undefined, sourcePath: location.pathname + location.search,
          sourceTitle: document.querySelector('main h1')?.textContent ?? undefined });
        showNotice('Saved to Inbox', { label: 'View', run: () => navigate('/') });
      } else if (mode === 'note') {
        const note = await captureNote(chosen.id, text);
        // Notes live in the L1 project Notebook (V3.8), so open it there.
        showNotice(`Noted in ${chosen.node.title}`, { label: 'Open', run: () => navigate(noteUrl(rootOf(tree.data, note.ownerId), note.eventId)) });
      } else {
        if (!parent) throw new Error('This item cannot hold Tasks');
        const task = await captureTask(parent.id, text);
        showNotice(`Task added to ${parent.title}`, { label: 'Open', run: () => navigate(nodePath(task.node.id)) });
      }
      onClose();
    } catch (cause) {
      setError(describeError(cause) + ' · Your text is still here.');
      setSaving(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !isComposing(event.nativeEvent)) {
      event.preventDefault();
      void save();
    }
  };

  return <ModalDialog label="Capture" onClose={onClose} className="modal-capture" portal>
    <form className="capture-form" onSubmit={(event) => void save(event)}>
      <textarea ref={area} data-autofocus rows={3} value={text} aria-label="What do you want to capture?"
        placeholder={mode === 'note' ? 'Write a note… first line becomes the title' : 'Task title… extra lines become the description'}
        onChange={(event) => setText(event.target.value)} onKeyDown={onKeyDown}/>
      <div className="capture-options">
        <div className="segmented capture-mode" role="group" aria-label="Capture as">
          {(['note', 'task'] as Mode[]).map((value) => <button key={value} type="button"
            className={mode === value ? 'btn is-active' : 'btn'} aria-pressed={mode === value}
            onClick={() => { setMode(value); area.current?.focus(); }}>{value === 'note' ? 'Note' : 'Task'}</button>)}
        </div>
        <label className="capture-target">
          <span>{mode === 'task' && parent && chosen && parent.id !== chosen.id ? 'Under' : 'To'}</span>
          <select value={known ? target : INBOX} onChange={(event) => setTarget(event.target.value)} aria-label="Where to save">
            <option value={INBOX}>Inbox (sort later)</option>
            {targets.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
          </select>
        </label>
        <button type="submit" className="btn btn-primary" disabled={saving || !text.trim()}>
          {saving ? 'Saving…' : 'Save'}</button>
      </div>
      {mode === 'task' && parent && chosen && parent.id !== chosen.id ?
        <p className="muted capture-hint">Tasks cannot nest below L3, so this goes under {parent.title}.</p> : null}
      <p className="muted capture-hint">Enter to save · Shift+Enter for a new line · Esc to close</p>
      {error ? <p role="alert" className="error-text">{error}</p> : null}
    </form>
  </ModalDialog>;
}
