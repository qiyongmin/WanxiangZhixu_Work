import { useEffect, useRef, useState } from 'react';
import { Icon } from './icons';

type Capture = { id: string; text: string; source: string; title: string };
function openInbox(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('kbw-focus-inbox', 1);
    request.onupgradeneeded = () => request.result.createObjectStore('captures', { keyPath: 'id' });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function captures(item?: Capture): Promise<Capture[]> {
  const db = await openInbox();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction('captures', item ? 'readwrite' : 'readonly');
      const store = tx.objectStore('captures');
      if (item) store.add(item);
      const all = store.getAll();
      tx.oncomplete = () => resolve(all.result.reverse());
      tx.onabort = () => reject(tx.error);
    });
  } finally { db.close(); }
}
export function FocusInbox() {
  const dialog = useRef<HTMLDialogElement>(null);
  const returnTarget = useRef<HTMLElement | null>(null);
  const returnRange = useRef<Range | null>(null);
  function rememberEditor() {
    const active = document.activeElement;
    returnTarget.current = active instanceof HTMLElement && active.isContentEditable ? active : null;
    const selection = window.getSelection();
    returnRange.current = returnTarget.current && selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  }
  function restoreEditor() {
    const editor = returnTarget.current;
    const range = returnRange.current;
    if (editor?.isConnected && range && editor.contains(range.commonAncestorContainer)) {
      editor.focus({ preventScroll: true });
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    }
    returnTarget.current = null;
    returnRange.current = null;
  }
  const [text, setText] = useState('');
  const [items, setItems] = useState<Capture[]>([]);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => { if (!notice) return; const t = setTimeout(() => setNotice(''), 2200); return () => clearTimeout(t); }, [notice]);
  async function show() {
    dialog.current?.showModal();
    try { setItems(await captures()); setError(''); }
    catch { setError('Inbox could not be loaded.'); }
  }
  async function save() {
    if (!text.trim() || saving) return;
    setSaving(true);
    try {
      const title = document.querySelector('main h1')?.textContent || document.title;
      setItems(await captures({ id: new Date().toISOString() + crypto.randomUUID(), text: text.trim(), source: location.pathname + location.search + location.hash, title }));
      setText(''); dialog.current?.close(); setNotice('Saved to Inbox');
    } catch { setError('Could not save. Your draft is still here.'); }
    finally { setSaving(false); }
  }
  return <><button type="button" className="btn toolbar-action" title="Quick Capture" aria-label="随手记" onPointerDown={rememberEditor} onClick={show}><Icon name="edit"/><span className="toolbar-action-label">随手记</span></button>
    <dialog ref={dialog} onClose={restoreEditor} className="focus-inbox" aria-label="Quick Capture">
      <form onSubmit={e => { e.preventDefault(); void save(); }}>
        <header><strong>Quick Capture</strong><button type="button" className="btn" onClick={() => dialog.current?.close()}>Close</button></header>
        <input autoFocus aria-label="Idea or task" placeholder="Idea or task…" value={text} onChange={e => setText(e.target.value)} />
        <button className="btn" disabled={saving || !text.trim()}>存入收件箱</button>
      </form>
      {error && <p role="alert">{error}</p>}
      <details><summary>Inbox on this browser · {items.length}</summary>{items.map(item => <article key={item.id}><p>{item.text}</p><a href={item.source}>{item.title}</a></article>)}</details>
    </dialog><span role="status" className={notice ? 'focus-toast' : 'visually-hidden'}>{notice}</span></>;
}
