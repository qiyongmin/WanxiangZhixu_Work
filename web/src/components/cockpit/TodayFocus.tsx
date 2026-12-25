import { useState } from 'react';
import { get } from '../../lib/api';
import { localNow, localToday } from '../../lib/dates';
import { describeError } from '../../lib/errors';
import { useQuery } from '../../lib/queryCache';
import { nodePath } from '../../lib/router';
import { updateNode } from '../../lib/taskWrite';
import type { CockpitView, TaskRow } from '../../lib/types';
import { AppLink } from '../AppLink';
import { useConfirmDone } from '../tasks/useTaskMover';

export function TodayFocus() {
  const day = localToday();
  const query = useQuery('cockpit:today', async signal => {
    const result = await get<CockpitView>('cockpit', { group: 'today', today: day, now: localNow() }, { signal });
    if (!result.today) throw new Error('Today could not be loaded');
    return result.today;
  }, { staleMs: 0 });
  const { confirm, dialog } = useConfirmDone();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [completed, setCompleted] = useState<{ row: TaskRow; revision: number; index: number } | null>(null);
  async function toggle(row: TaskRow, index: number) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (completed?.row.id === row.id) {
        await updateNode(row.id, completed.revision, { status: row.status });
        setCompleted(null);
      } else if (row.openChildCount === 0 || await confirm(row.openChildCount)) {
        // Only ask when open Sub-Tasks remain; otherwise the inline Undo is the safety net.
        const result = await updateNode(row.id, row.revision, { status: 'Done' });
        setCompleted({ row, revision: result.node.revision, index });
      }
    } catch (cause) { setError(describeError(cause)); }
    finally { setBusy(false); }
  }
  const data = query.data;
  const rows = data?.ok ? data.items.filter(row => row.status !== 'Done' && row.id !== completed?.row.id) : [];
  if (completed) rows.splice(completed.index, 0, completed.row);
  const failure = error || (query.status === 'error' ? describeError(query.error) : data && !data.ok ? data.error : '');
  return <section className="today-focus" aria-label="Today’s focus"><header><h2>Today’s focus</h2><time dateTime={day}>{day}</time></header>
    {failure && <p role="alert">{failure} <button className="btn" onClick={() => { setError(''); void query.refetch(); }}>Refresh</button></p>}
    {!data && !failure && <p role="status">Loading tasks…</p>}
    {data?.ok && !rows.length && <p className="muted">No tasks due today.</p>}
    <ul>{rows.map((row, index) => <li key={row.id} data-completed={row.id === completed?.row.id}>
      <input type="checkbox" checked={row.id === completed?.row.id} disabled={busy} onChange={() => void toggle(row,index)} aria-label={(row.id === completed?.row.id ? 'Undo completion of ' : 'Complete ') + row.title}/>
      <AppLink to={nodePath(row.id)}>{row.title}</AppLink>
      {row.id === completed?.row.id && <button className="btn" disabled={busy} onClick={() => void toggle(row,index)}>Undo</button>}
    </li>)}</ul>
    {data?.ok && data.total > data.items.length && <p>Showing {data.items.length} of {data.total} tasks.</p>}
    {dialog}</section>;
}
