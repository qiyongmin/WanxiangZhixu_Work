// V3.12: a task opens in a side drawer wherever it is listed (L1/L2 boards and lists, Cockpit),
// so reading or editing a task never needs a trip to its L2 page. URL state: ?task=<id>.
import { useCallback, useEffect, useRef } from 'react';
import { get } from '../../lib/api';
import { rootOf } from '../../lib/capture';
import { pushOverlay } from '../../lib/keyboard';
import { useQuery } from '../../lib/queryCache';
import { navigate, nodePath, useAppPath } from '../../lib/router';
import type { TreeView } from '../../lib/types';
import { Icon } from '../icons';
import { TaskContext } from './OutlinePage';

/** Read/write the `?task=` parameter of the current page, keeping its other parameters. */
export function useTaskDrawer(): { taskId: string | null; open: (id: string) => void; close: () => void } {
  const path = useAppPath();
  const [base = '/', query = ''] = path.split('?', 2);
  const taskId = new URLSearchParams(query).get('task');
  const go = useCallback((id: string | null) => {
    const params = new URLSearchParams(query);
    if (id) params.set('task', id); else params.delete('task');
    params.delete('focus');
    navigate(base + (params.toString() ? '?' + params.toString() : ''), { replace: true });
  }, [base, query]);
  return { taskId, open: go, close: useCallback(() => go(null), [go]) };
}

export function TaskDrawer({ taskId, onClose, onOpenTask }: { taskId: string; onClose: () => void; onOpenTask: (id: string) => void }) {
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const panel = useRef<HTMLElement>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    panel.current?.focus({ preventScroll: true });
    const release = pushOverlay(() => closeRef.current());
    return () => { release(); if (opener?.isConnected) opener.focus({ preventScroll: true }); };
  }, []);
  const node = tree.data?.nodes.find((n) => n.id === taskId);
  const rootId = rootOf(tree.data, taskId);
  const parent = node?.parentId ? tree.data?.nodes.find((n) => n.id === node.parentId) : undefined;
  return <div className="task-drawer-layer">
    <div className="task-drawer-scrim" aria-hidden="true" onClick={onClose}/>
    <aside ref={panel} className="task-drawer" role="dialog" aria-modal="false" aria-label="Task details" tabIndex={-1}>
      {parent ? <nav className="task-drawer-path" aria-label="Task location">
        <button type="button" className="link-button" onClick={() => navigate(nodePath(parent.id))}>
          <Icon name="blocks" size={13}/> {parent.title}</button>
      </nav> : null}
      <TaskContext key={taskId} taskId={taskId} rootId={rootId} onClose={onClose} onOpenTask={onOpenTask}/>
    </aside>
  </div>;
}

/** Drop-in: the drawer for the current page's `?task=`. */
export function PageTaskDrawer() {
  const { taskId, open, close } = useTaskDrawer();
  return taskId ? <TaskDrawer taskId={taskId} onClose={close} onOpenTask={open}/> : null;
}
