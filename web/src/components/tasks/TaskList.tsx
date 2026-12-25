import { useEffect, useMemo, type ReactNode } from 'react';
import { useListNav } from '../../lib/keyboard';
import { L, L2 } from '../../lib/labels';
import { navigate, nodePath } from '../../lib/router';
import type { Status, TaskRow } from '../../lib/types';
import { TaskRowItem } from './TaskRowItem';

interface Props {
  tasks: readonly TaskRow[];
  today: string;
  /** `?focus=<taskId>`：滚动到该行并高亮。 */
  focusId?: string | null;
  onStatusChange?: (task: TaskRow, to: Status) => void;
  inlineDue?: boolean;
  sourceLinks?: boolean;
  expandedId?: string | null;
  onToggleExpand?: (id: string) => void;
  renderExpanded?: (task: TaskRow) => ReactNode;
}

/** Task 列表：J/K/Enter 导航；`content-visibility:auto` 让 500 条无需虚拟化。 */
export function TaskList({ tasks, today, focusId, onStatusChange, inlineDue, sourceLinks, expandedId, onToggleExpand, renderExpanded }: Props) {
  const ids = useMemo(() => tasks.map((task) => task.id), [tasks]);
  const nav = useListNav(ids, (id) => navigate(nodePath(id)));
  const { setActiveId } = nav;

  useEffect(() => {
    const target = focusId ?? expandedId;
    if (!target) return;
    const row = Array.from(document.querySelectorAll<HTMLElement>('[data-task-id]')).find(
      (element) => element.dataset.taskId === target,
    );
    row?.scrollIntoView?.({ block: 'center' });
    // Scroll only when the requested row changes, not on every expand toggle.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusId, ids]);

  return (
    <div className="task-table">
      <div className="task-list-head" aria-hidden="true">
        <span>{L.fieldTitle}</span>
        <span>{L.fieldStatus}</span>
        <span>{L2.priority}</span>
        <span>{L2.due}</span>
      </div>
      <ul className="task-list" aria-label={L2.taskListLabel}>
        {tasks.map((task) => (
          <TaskRowItem
            key={task.id}
            task={task}
            today={today}
            active={nav.activeId === task.id}
            focused={focusId === task.id}
            onActivate={setActiveId}
            onStatusChange={onStatusChange}
            inlineDue={inlineDue} sourceLinks={sourceLinks}
            expanded={expandedId === task.id} onToggleExpand={onToggleExpand}
          >{expandedId === task.id && renderExpanded ? renderExpanded(task) : null}</TaskRowItem>
        ))}
      </ul>
    </div>
  );
}
