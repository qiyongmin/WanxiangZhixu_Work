// Unified capture: one input for notes and tasks, plus the server-side Inbox.
import { get, post } from './api';
import { afterWrite } from './nodeData';
import { invalidate } from './queryCache';
import type { NodeResult, TreeNode, TreeView } from './types';
import { localToday } from './dates';

export interface CaptureTarget {
  id: string;
  label: string;
  node: TreeNode;
}

const WORK_KINDS = new Set(['initiative', 'knowledge_collection', 'topic', 'workstream', 'campaign', 'task', 'action']);

/** Every active L1/L2/L3 Work node, labelled "L1 › L2 › L3", in tree order. */
export function captureTargets(view: TreeView | undefined): CaptureTarget[] {
  if (!view) return [];
  const byId = new Map(view.nodes.map((node) => [node.id, node] as const));
  const label = (node: TreeNode): string => {
    const parts: string[] = [];
    let current: TreeNode | undefined = node;
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      parts.unshift(current.title);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return parts.join(' › ');
  };
  return view.nodes
    .filter((node) => WORK_KINDS.has(node.kind) && node.depth >= 1 && node.depth <= 3)
    .map((node) => ({ id: node.id, label: label(node), node }));
}

/** Tasks cannot nest below L3: a capture made on an L3 Task goes to its parent. */
export function taskParentFor(target: TreeNode, view: TreeView | undefined): TreeNode | undefined {
  if ((target.kind === 'task' || target.kind === 'action') && target.depth >= 3) {
    return view?.nodes.find((node) => node.id === target.parentId);
  }
  return target;
}

/** First line is the title; the whole text is kept for the body/description. */
export function splitCapture(text: string): { title: string; rest: string } {
  const lines = text.trim().split('\n');
  const first = (lines[0] ?? '').trim() || 'Note';
  const title = Array.from(first).length > 200 ? Array.from(first).slice(0, 199).join('') + '…' : first;
  return { title, rest: lines.slice(1).join('\n').trim() };
}

export interface NoteResult { eventId: string; pageId: string; ownerId: string; title: string; eventDate: string }

export async function captureNote(nodeId: string, text: string, options: { kind?: EventKind; eventDate?: string } = {}): Promise<NoteResult> {
  const result = await post<NoteResult>('capture-note', { id: nodeId, text,
    ...(options.kind && options.kind !== 'journal' ? { kind: options.kind } : {}), ...(options.eventDate ? { eventDate: options.eventDate } : {}) });
  invalidate('notebook-v36-');
  invalidate('notebook-timeline:');
  return result;
}

export async function captureTask(parentId: string, text: string, props: { dueDate?: string; priority?: string } = {}): Promise<NodeResult> {
  const { title, rest } = splitCapture(text);
  const result = await post<NodeResult>('node-create', {
    kind: 'task', parentId, title, ...(rest ? { description: rest.slice(0, 10000) } : {}),
    ...(props.dueDate ? { dueDate: props.dueDate } : {}), ...(props.priority ? { priority: props.priority } : {}),
  });
  afterWrite(result.node);
  return result;
}

export interface InboxItem {
  id: string;
  text: string;
  source_path: string | null;
  source_title: string | null;
  context_id: string | null;
  origin: string;
  created_at: string;
}

export async function addToInbox(text: string, extra: Record<string, unknown> = {}): Promise<void> {
  await post('inbox-add', { text, ...extra });
  invalidate('inbox');
}

export async function resolveInbox(itemId: string, result: 'note' | 'task' | 'dismiss',
  extra: Record<string, unknown> = {}): Promise<void> {
  await post('inbox-resolve', { itemId, result, ...extra });
  invalidate('inbox');
}

export const fetchInbox = (signal: AbortSignal) =>
  get<{ items: InboxItem[]; total: number }>('inbox', {}, { signal });

export const noteUrl = (ownerId: string, eventId: string) =>
  `/n/${encodeURIComponent(ownerId)}/journal?event=${encodeURIComponent(eventId)}`;

export const CAPTURE_EVENT = 'kbw:capture';
/** Open the Capture dialog preset to a target item (e.g. "+ Note" on an L2 box or an L3 row). */
export function openCapture(targetId: string, mode: 'note' | 'task' = 'note'): void {
  window.dispatchEvent(new CustomEvent(CAPTURE_EVENT, { detail: { targetId, mode } }));
}

/** L1 root of a node in the tree (the node itself for an L1). */
export function rootOf(view: TreeView | undefined, id: string): string {
  const byId = new Map((view?.nodes ?? []).map((node) => [node.id, node] as const));
  let current = byId.get(id);
  const seen = new Set<string>();
  while (current?.parentId && byId.has(current.parentId) && !seen.has(current.id)) {
    seen.add(current.id);
    current = byId.get(current.parentId);
  }
  return current?.id ?? id;
}

// ---- Composer commands (V3.11) ----
export type EventKind = 'journal' | 'meeting' | 'decision' | 'milestone' | 'other';
export type CaptureKind = 'note' | 'task' | 'workstream' | 'event' | 'page';
export interface CaptureCommand { cmd: string; kind: CaptureKind; eventKind?: EventKind; label: string; hint: string }
/** Every command the page composer understands, in menu order. */
export const CAPTURE_COMMANDS: readonly CaptureCommand[] = [
  { cmd: '/t', kind: 'task', label: 'Task', hint: 'a task here · add @fri for the due date, !high for priority' },
  { cmd: '/w', kind: 'workstream', label: 'Workstream', hint: 'a new workstream (campaign) in this project' },
  { cmd: '/e', kind: 'event', eventKind: 'other', label: 'Event', hint: 'an Event in the Journal · @date sets the day' },
  { cmd: '/m', kind: 'event', eventKind: 'meeting', label: 'Meeting', hint: 'a meeting note in the Journal' },
  { cmd: '/d', kind: 'event', eventKind: 'decision', label: 'Decision', hint: 'a decision in the Journal' },
  { cmd: '/ms', kind: 'event', eventKind: 'milestone', label: 'Milestone', hint: 'a milestone in the Journal' },
  { cmd: '/p', kind: 'page', label: 'Page', hint: 'a new page in Notes (first line = title)' },
];
const ALIASES: Record<string, string> = { '/task': '/t', '/ws': '/w', '/workstream': '/w', '/campaign': '/w', '/event': '/e',
  '/meeting': '/m', '/decision': '/d', '/milestone': '/ms', '/page': '/p' };
const PRIORITY_TOKENS: Record<string, string> = { u: 'Urgent', urgent: 'Urgent', h: 'High', high: 'High', m: 'Medium', medium: 'Medium', med: 'Medium', l: 'Low', low: 'Low' };
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const WEEKDAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const iso = (d: Date) => localToday(d);

/**
 * Resolve "@…" date words. Events look back (a weekday means the latest one, today included);
 * tasks look ahead (the next one, today included). Returns null when the word is not a date.
 */
export function resolveDateWord(word: string, direction: 'past' | 'future', today = localToday()): string | null {
  const w = word.toLowerCase();
  const base = new Date(today + 'T12:00:00');
  const shift = (days: number) => { const d = new Date(base); d.setDate(d.getDate() + days); return iso(d); };
  if (w === 'today') return today;
  if (w === 'yesterday') return shift(-1);
  if (w === 'tomorrow') return shift(1);
  const day = WEEKDAYS.includes(w) ? WEEKDAYS.indexOf(w) : WEEKDAY_NAMES.indexOf(w);
  if (day >= 0) {
    const diff = direction === 'future' ? (day - base.getDay() + 7) % 7 : -((base.getDay() - day + 7) % 7);
    return shift(diff);
  }
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(w);
  const year = Number(today.slice(0, 4));
  if (!m) { const short = /^(\d{1,2})[-/.](\d{1,2})$/.exec(w); if (short) m = [w, String(year), short[1]!, short[2]!] as unknown as RegExpExecArray; }
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12);
  if (d.getMonth() !== Number(m[2]) - 1 || d.getDate() !== Number(m[3])) return null;
  return iso(d);
}

export interface ParsedCapture { kind: CaptureKind; eventKind: EventKind; text: string; date: string | null; priority: string | null; command: CaptureCommand | null }

/** "/t Review deck @fri !high" → a task titled "Review deck", due next Friday, High. Plain text is a Journal note. */
export function parseCapture(raw: string, today = localToday()): ParsedCapture {
  let text = raw.trim();
  let command: CaptureCommand | null = null;
  const head = /^(\/[a-z]+)(?=\s|$)/i.exec(text);
  if (head) {
    const name = head[1]!.toLowerCase();
    command = CAPTURE_COMMANDS.find((c) => c.cmd === (ALIASES[name] ?? name)) ?? null;
    if (command) text = text.slice(head[0].length).trim();
  }
  const kind: CaptureKind = command?.kind ?? 'note';
  const eventKind: EventKind = command?.eventKind ?? 'journal';
  let date: string | null = null, priority: string | null = null;
  if (kind === 'task' || kind === 'event' || kind === 'note') {
    const [first = '', ...more] = text.split('\n');
    const words = first.split(/(\s+)/);
    const kept = words.filter((word) => {
      const at = /^@(\S+)$/.exec(word);
      if (at && !date) { const value = resolveDateWord(at[1]!, kind === 'task' ? 'future' : 'past', today); if (value) { date = value; return false; } }
      const bang = /^!(\w+)$/.exec(word);
      if (kind === 'task' && bang && !priority && PRIORITY_TOKENS[bang[1]!.toLowerCase()]) { priority = PRIORITY_TOKENS[bang[1]!.toLowerCase()]!; return false; }
      return true;
    });
    text = [kept.join('').replace(/\s{2,}/g, ' ').trim(), ...more].join('\n').trim();
  }
  return { kind, eventKind, text, date, priority, command };
}

/** Commands that match what is typed so far ("/" alone lists them all). */
export function commandSuggestions(raw: string): CaptureCommand[] {
  const m = /^(\/[a-z]*)$/i.exec(raw.trim());
  if (!m) return [];
  const typed = m[1]!.toLowerCase();
  return CAPTURE_COMMANDS.filter((c) => c.cmd.startsWith(typed) || c.label.toLowerCase().startsWith(typed.slice(1)));
}

// ---- "#target" in the composer (V3.12) ----
const normTitle = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
/** "#ITSAC-Assessment" style token for an item title. */
export const hashToken = (title: string) => '#' + title.trim().replace(/\s+/g, '-');

/** Items whose title starts with (or contains) the typed text, best first. `rootId` limits to one project. */
export function hashCandidates(view: TreeView | undefined, rootId: string | null, typed: string, limit = 6): TreeNode[] {
  if (!view) return [];
  const want = normTitle(typed);
  const pool = view.nodes.filter((n) => WORK_KINDS.has(n.kind) && n.depth >= 1 && n.depth <= 3
    && (!rootId || (n.id !== rootId && rootOf(view, n.id) === rootId)));
  const score = (n: TreeNode) => {
    const t = normTitle(n.title);
    if (!want) return 2;
    if (t === want) return 0;
    if (t.startsWith(want)) return 1;
    if (t.includes(want)) return 3;
    return 9;
  };
  return pool.map((n) => [n, score(n)] as const).filter(([, s]) => s < 9)
    .sort((a, b) => a[1] - b[1] || a[0].depth - b[0].depth || a[0].title.length - b[0].title.length)
    .slice(0, limit).map(([n]) => n);
}

/** The first "#word" in the first line that names an item becomes the target; the word is removed. */
export function extractHashTarget(text: string, view: TreeView | undefined, rootId: string | null): { node: TreeNode; text: string } | null {
  const [first = '', ...more] = text.split('\n');
  const re = /(^|\s)#([^\s#]+)/g;
  for (let m = re.exec(first); m; m = re.exec(first)) {
    const best = hashCandidates(view, rootId, m[2]!, 1)[0];
    if (best && normTitle(best.title).startsWith(normTitle(m[2]!))) {
      const line = (first.slice(0, m.index) + m[1] + first.slice(m.index + m[0].length)).replace(/\s{2,}/g, ' ').trim();
      return { node: best, text: [line, ...more].join('\n').trim() };
    }
  }
  return null;
}

/** L1/L2 (… maxDepth) items of every project as an indented list, for target pickers. */
export function treeTargets(view: TreeView | undefined, maxDepth = 2): { id: string; label: string; node: TreeNode }[] {
  if (!view) return [];
  return view.nodes.filter((n) => WORK_KINDS.has(n.kind) && n.depth >= 1 && n.depth <= maxDepth)
    .map((n) => ({ id: n.id, node: n, label: (n.depth > 1 ? '\u00a0\u00a0\u00a0'.repeat(n.depth - 1) + '└ ' : '') + n.title }));
}
