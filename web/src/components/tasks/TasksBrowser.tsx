import { lazy, Suspense, useCallback, useMemo, useState, type ReactNode } from 'react';
import { localToday } from '../../lib/dates';
import { describeError } from '../../lib/errors';
import { emptyFilters, filterTasks, sortTasks, type TaskFilterState } from '../../lib/filters';
import { L, L2 } from '../../lib/labels';
import type { QueryResult } from '../../lib/queryCache';
import { DEFAULT_TASKS_VIEW, KEYS, readJson, validateTasksView, writeJson, type TasksViewState } from '../../lib/storage';
import type { Status, TaskRow, TasksView } from '../../lib/types';
import { Icon } from '../icons';
import { DisclosureMenu, IconMenu } from '../Menu';
import { TaskFilters, type SectionOption } from './TaskFilters';
import { TaskList } from './TaskList';

const Kanban = lazy(() => import('./Kanban'));

/** 列表/看板与「仅直属」：持久化到 `kbw:v1:tasks-view`，非法值回退「列表 + 仅直属关闭」。 */
export function useTasksViewState(): [TasksViewState, (patch: Partial<TasksViewState>) => void] {
  const [state, setState] = useState<TasksViewState>(() => readJson(KEYS.tasksView, validateTasksView, DEFAULT_TASKS_VIEW));
  const update = useCallback((patch: Partial<TasksViewState>) => {
    setState((current) => {
      const next = { ...current, ...patch };
      writeJson(KEYS.tasksView, next);
      return next;
    });
  }, []);
  return [state, update];
}

interface Props {
  query: QueryResult<TasksView>;
  queryKey: string;
  filters: TaskFilterState;
  onFiltersChange: (next: TaskFilterState) => void;
  view: TasksViewState['view'];
  onViewChange: (view: TasksViewState['view']) => void;
  /** 只在「任务 Tab」提供。 */
  directOnly?: { value: boolean; onChange: (value: boolean) => void };
  sections?: readonly SectionOption[];
  /** 额外可选 Tag（例如来自 view=tags）；与已加载 Task 的 Tag 合并。 */
  extraTags?: readonly string[];
  focusId?: string | null;
  banner?: ReactNode;
  /** 提供时列表行内可修改 Status（My_Tasks）。 */
  onStatusChange?: (task: TaskRow, to: Status) => void;
  /** When provided, a compact "+" button (New Task) is shown in the toolbar. */
  onCreate?: () => void;
  /** L1 Canvas only: source scope choices are strictly the current L1 and its direct L2 children. */
  sourceOptions?: readonly { id: string; label: string }[];
  projectRootId?: string;
  inlineDue?: boolean;
  expandedId?: string | null;
  onToggleExpand?: (id: string) => void;
  renderExpanded?: (task: TaskRow) => ReactNode;
  /** V3.9 quiet toolbar: search icon + one Filter popover; List/Board move into ⋯; hidden for short lists. */
  compact?: boolean;
}

/** Short lists need no search or filters in the compact toolbar. */
export const COMPACT_TOOLBAR_MIN = 9;

/** 任务 Tab 与 My_Tasks 共用：工具栏、过滤、两种空态、错误条（保留已显示内容）、列表/看板。 */
export function TasksBrowser({
  query,
  queryKey,
  filters,
  onFiltersChange,
  view,
  onViewChange,
  directOnly,
  sections,
  extraTags,
  focusId,
  banner,
  onStatusChange,
  onCreate,
  sourceOptions,
  projectRootId,
  inlineDue = false,
  expandedId,
  onToggleExpand,
  renderExpanded,
  compact = false,
}: Props) {
  const [keyword, setKeyword] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [source, setSource] = useState('');
  const today = localToday();
  const all = query.data?.items;
  const tags = useMemo(() => {
    const set = new Set<string>(extraTags ?? []);
    for (const task of all ?? []) for (const tag of task.tags) set.add(tag);
    return Array.from(set).sort();
  }, [all, extraTags]);
  const visible = useMemo(() => {
    const filtered = filterTasks(all ?? [], filters);
    const needle = keyword.trim().toLowerCase();
    const matched = needle ? filtered.filter((task) => task.title.toLowerCase().includes(needle)) : filtered;
    const scoped = !projectRootId || !source ? matched : matched.filter(task =>
      source === projectRootId ? task.parentId === projectRootId :
      task.parentId === source || task.path.some(item => item.id === source));
    return sortTasks(scoped);
  }, [all, filters, keyword, projectRootId, source]);

  const clearAll = () => {
    onFiltersChange(emptyFilters());
    setKeyword('');
    setSource('');
  };

  let body: ReactNode;
  if (!all) {
    body =
      query.status === 'error' ? null : (
        <p className="muted" role="status">
          {L.loading}
        </p>
      );
  } else if (all.length === 0) {
    body = <p className="muted">{L2.tasksEmptyScope}</p>;
  } else if (visible.length === 0) {
    body = (
      <div>
        <p className="muted">{L2.tasksEmptyFilter}</p>
        <button type="button" className="btn" onClick={clearAll}>
          {L2.clearFilters}
        </button>
      </div>
    );
  } else if (view === 'kanban') {
    body = (
      <Suspense
        fallback={
          <p className="muted" role="status">
            {L.loading}
          </p>
        }
      >
        <Kanban tasks={visible} queryKey={queryKey} today={today} inlineDue={inlineDue}/>
      </Suspense>
    );
  } else {
    body = <TaskList tasks={visible} today={today} focusId={focusId} onStatusChange={onStatusChange}
      inlineDue={inlineDue} sourceLinks={Boolean(projectRootId)}
      expandedId={expandedId} onToggleExpand={onToggleExpand} renderExpanded={renderExpanded}/>;
  }

  const filterCount = filters.status.length + filters.priority.length + filters.tag.length + filters.section.length
    + (filters.dueFrom || filters.dueTo ? 1 : 0) + (source ? 1 : 0);
  const sourceSelect = sourceOptions?.length ? <label className="l1-source-filter">Source
    <select aria-label="Filter tasks by Workstream source" value={source}
      onChange={event=>setSource(event.target.value)}>
      <option value="">All Project</option>
      {sourceOptions.map(option=><option key={option.id} value={option.id}>{option.label}</option>)}
    </select></label> : null;
  const showTools = !compact || (all?.length ?? 0) >= COMPACT_TOOLBAR_MIN || filterCount > 0 || keyword !== '';
  const toolbar = compact ? (
    <div className="tasks-toolbar is-compact">
      {showTools ? <>
        {searchOpen || keyword ? <label className="keyword">
          <span className="visually-hidden">{L2.keywordLabel}</span>
          <input type="search" data-search-input autoFocus placeholder={L2.keywordLabel} value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onBlur={() => { if (!keyword) setSearchOpen(false); }}/>
        </label> : <button type="button" className="btn btn-icon" aria-label={L2.keywordLabel} title={L2.keywordLabel}
          onClick={() => setSearchOpen(true)}><Icon name="search" size={16}/></button>}
        <DisclosureMenu className="tasks-filter-pop">
          <summary className={filterCount ? 'btn has-selection' : 'btn'}>Filter{filterCount ? <span className="task-filter-count">{filterCount}</span> : null}</summary>
          <div className="tasks-filter-pop-body">
            <TaskFilters filters={filters} onChange={onFiltersChange} tags={tags} sections={sections}/>
            {sourceSelect}
          </div>
        </DisclosureMenu>
      </> : null}
      <span className="muted task-count" aria-live="polite">{all ? L2.taskCountText(visible.length) : ''}</span>
      <IconMenu label="View options" icon="more" align="end" items={[
        { key: 'list', label: L2.viewList, icon: 'list', disabled: view === 'list', onSelect: () => onViewChange('list') },
        { key: 'kanban', label: L2.viewKanban, icon: 'board', disabled: view === 'kanban', onSelect: () => onViewChange('kanban') },
        ...(directOnly ? [{ key: 'direct', label: (directOnly.value ? '✓ ' : '') + L2.directOnly, icon: 'tasks' as const,
          onSelect: () => directOnly.onChange(!directOnly.value) }] : []),
      ]}/>
      {onCreate ? <button type="button" className="btn btn-icon btn-primary toolbar-end" aria-label={L2.newTask} title={L2.newTask} onClick={onCreate}>
        <Icon name="plus"/></button> : null}
    </div>
  ) : null;

  return (
    <div className={compact ? 'tasks-browser is-compact' : 'tasks-browser'}>
      {toolbar ?? <div className="tasks-toolbar">
        <div className="segmented" role="group" aria-label={L2.viewSwitchLabel}>
          {(['list', 'kanban'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={view === value ? 'btn is-active' : 'btn'}
              aria-label={value === 'list' ? L2.viewList : L2.viewKanban}
              aria-pressed={view === value}
              onClick={() => onViewChange(value)}
            >
              <Icon name={value === 'list' ? 'list' : 'board'} />
              <span>{value === 'list' ? L2.viewList : L2.viewKanban}</span>
            </button>
          ))}
        </div>
        {directOnly ? (
          <label className="check-row">
            <input
              type="checkbox"
              checked={directOnly.value}
              onChange={(event) => directOnly.onChange(event.target.checked)}
            />
            <span>{L2.directOnly}</span>
          </label>
        ) : null}
        <label className="keyword">
          <span className="visually-hidden">{L2.keywordLabel}</span>
          <input
            type="search"
            data-search-input
            placeholder={L2.keywordLabel}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
        </label>
        <span className="muted task-count" aria-live="polite">
          {all ? L2.taskCountText(visible.length) : ''}
        </span>
        <div className="board-filter-group"><TaskFilters filters={filters} onChange={onFiltersChange} tags={tags} sections={sections} />
        {sourceOptions?.length ? <label className="l1-source-filter">Source
          <select aria-label="Filter tasks by Workstream source" value={source}
            onChange={event=>setSource(event.target.value)}>
            <option value="">All Project</option>
            {sourceOptions.map(option=><option key={option.id} value={option.id}>{option.label}</option>)}
          </select></label>:null}</div>
        {onCreate ? (
          <button type="button" className="btn btn-icon btn-primary toolbar-end" aria-label={L2.newTask} title={L2.newTask} onClick={onCreate}>
            <Icon name="plus" />
          </button>
        ) : null}
      </div>}
      {banner}
      {query.status === 'error' ? (
        <div className="error-bar" role="alert">
          <span>
            {L2.tasksLoadFailed}: {describeError(query.error)}
          </span>
          <button type="button" className="btn" onClick={() => void query.refetch()}>
            {L.retry}
          </button>
        </div>
      ) : null}
      {body}
    </div>
  );
}
