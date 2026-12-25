// Unified capture: one input for notes and tasks, plus the server-side Inbox.
import { get, post } from './api';
import { afterWrite } from './nodeData';
import { invalidate } from './queryCache';
import type { NodeResult, TreeNode, TreeView } from './types';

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

export async function captureNote(nodeId: string, text: string): Promise<NoteResult> {
  const result = await post<NoteResult>('capture-note', { id: nodeId, text });
  invalidate('notebook-v36-');
  invalidate('notebook-timeline:');
  return result;
}

export async function captureTask(parentId: string, text: string): Promise<NodeResult> {
  const { title, rest } = splitCapture(text);
  const result = await post<NodeResult>('node-create', {
    kind: 'task', parentId, title, ...(rest ? { description: rest.slice(0, 10000) } : {}),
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
  `/n/${encodeURIComponent(ownerId)}/notes?view=timeline&event=${encodeURIComponent(eventId)}`;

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
