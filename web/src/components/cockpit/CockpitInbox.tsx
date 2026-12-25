import { useMemo, useState } from 'react';
import { get } from '../../lib/api';
import {
  captureTargets, captureTask, fetchInbox, resolveInbox, taskParentFor, type InboxItem,
} from '../../lib/capture';
import { describeError } from '../../lib/errors';
import { showNotice } from '../../lib/notice';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath } from '../../lib/router';
import type { TreeView } from '../../lib/types';
import { AppLink } from '../AppLink';
import { Icon } from '../icons';

/** Captures without a project yet. Each one is sorted with one choice + one click. Hidden when empty. */
export function CockpitInbox() {
  const inbox = useQuery('inbox', fetchInbox, { staleMs: 0 });
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const targets = useMemo(() => captureTargets(tree.data), [tree.data]);
  const items = inbox.data?.items ?? [];
  if (!items.length) return null;
  return <section className="cockpit-inbox" aria-label="Inbox">
    <header><h2>Inbox</h2><span className="muted">{inbox.data?.total} to sort</span></header>
    <ul>{items.map((item) => <InboxRow key={item.id} item={item} targets={targets} tree={tree.data}/>)}</ul>
  </section>;
}

function InboxRow({ item, targets, tree }: { item: InboxItem; targets: ReturnType<typeof captureTargets>; tree: TreeView | undefined }) {
  const [target, setTarget] = useState(item.context_id && targets.some((t) => t.id === item.context_id) ? item.context_id : '');
  const [busy, setBusy] = useState(false);
  const chosen = targets.find((entry) => entry.id === target);
  const [first, ...rest] = item.text.split('\n');
  const run = async (kind: 'note' | 'task' | 'dismiss') => {
    if (busy) return;
    setBusy(true);
    try {
      if (kind === 'note' && chosen) {
        await resolveInbox(item.id, 'note', { nodeId: chosen.id });
        showNotice(`Noted in ${chosen.node.title}`, { label: 'Open', run: () => navigate(nodePath(chosen.id, 'notes')) });
      } else if (kind === 'task' && chosen) {
        const parent = taskParentFor(chosen.node, tree);
        if (!parent) throw new Error('This item cannot hold Tasks');
        const task = await captureTask(parent.id, item.text);
        await resolveInbox(item.id, 'task', { taskId: task.node.id });
        showNotice(`Task added to ${parent.title}`, { label: 'Open', run: () => navigate(nodePath(task.node.id)) });
      } else if (kind === 'dismiss') {
        await resolveInbox(item.id, 'dismiss');
      }
    } catch (cause) {
      showNotice('Inbox: ' + describeError(cause));
      setBusy(false);
    }
  };
  return <li className="cockpit-inbox-item">
    <div className="cockpit-inbox-text">
      <strong>{first}</strong>
      {rest.length ? <span className="muted">{rest.join(' ').slice(0, 160)}</span> : null}
      <small className="muted">{item.created_at.slice(0, 10)}
        {item.source_path && item.source_title ? <> · <AppLink to={item.source_path.replace(/^\/app/, '') || '/'}>{item.source_title}</AppLink></> : null}
      </small>
    </div>
    <div className="cockpit-inbox-actions">
      <select value={target} onChange={(event) => setTarget(event.target.value)} aria-label={'Where does this go: ' + first}>
        <option value="">Choose where…</option>
        {targets.map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
      </select>
      <button type="button" className="btn" disabled={busy || !chosen} onClick={() => void run('note')}>Note</button>
      <button type="button" className="btn" disabled={busy || !chosen} onClick={() => void run('task')}>Task</button>
      <button type="button" className="btn btn-icon" disabled={busy} title="Done, nothing to keep"
        aria-label={'Dismiss: ' + first} onClick={() => void run('dismiss')}><Icon name="check" size={15}/></button>
    </div>
  </li>;
}

