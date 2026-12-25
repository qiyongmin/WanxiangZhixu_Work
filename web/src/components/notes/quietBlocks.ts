// V3.10 Quiet-style blocks for the structured Page editor: callouts and toggles.
// JSON is the source of truth; the server renders <div data-callout> and
// <details><summary>…</summary><div>…</div></details> (see work_notebook_v35._render).
import { InputRule, Node, mergeAttributes } from '@tiptap/core';
import type { Editor, JSONContent } from '@tiptap/react';

export const CALLOUT_TONES = ['info', 'tip', 'warn', 'danger', 'note'] as const;
export type CalloutTone = typeof CALLOUT_TONES[number];
export const CALLOUT_LABEL: Record<CalloutTone, string> = {
  info: 'Info', tip: 'Tip', warn: 'Warning', danger: 'Important', note: 'Note',
};

export const calloutJson = (tone: CalloutTone = 'info', text = ''): JSONContent => ({
  type: 'callout', attrs: { tone },
  content: [{ type: 'paragraph', ...(text ? { content: [{ type: 'text', text }] } : {}) }],
});
export const toggleJson = (summary = 'Toggle'): JSONContent => ({
  type: 'details', attrs: { open: true },
  content: [
    // ProseMirror rejects empty text nodes: an empty summary has no content.
    { type: 'detailsSummary', ...(summary ? { content: [{ type: 'text', text: summary }] } : {}) },
    { type: 'detailsContent', content: [{ type: 'paragraph' }] },
  ],
});

export const Callout = Node.create({
  name: 'callout',
  group: 'block',
  content: 'block+',
  defining: true,
  addAttributes() {
    return {
      tone: {
        default: 'info',
        parseHTML: (element: HTMLElement) => {
          const value = element.getAttribute('data-callout');
          return (CALLOUT_TONES as readonly string[]).includes(value ?? '') ? value : 'info';
        },
        renderHTML: (attrs: Record<string, unknown>) => ({ 'data-callout': String(attrs.tone || 'info') }),
      },
    };
  },
  parseHTML() { return [{ tag: 'div[data-callout]' }]; },
  renderHTML({ HTMLAttributes }) { return ['div', mergeAttributes(HTMLAttributes, { class: 'kbw-callout' }), 0]; },
  addInputRules() {
    // ">! " at the start of an empty line turns it into a callout.
    return [new InputRule({
      find: /^>!\s$/,
      handler: ({ range, chain }) => { chain().deleteRange(range).insertContent(calloutJson()).run(); },
    })];
  },
});

export const DetailsSummary = Node.create({
  name: 'detailsSummary',
  content: 'inline*',
  defining: true,
  selectable: false,
  parseHTML() { return [{ tag: 'summary' }]; },
  renderHTML({ HTMLAttributes }) { return ['div', mergeAttributes(HTMLAttributes, { class: 'kbw-toggle-summary' }), 0]; },
  addKeyboardShortcuts() {
    return {
      // Enter in the summary opens the toggle and moves into its content.
      Enter: ({ editor }) => {
        const { $from, empty } = editor.state.selection;
        if (!empty || $from.parent.type.name !== this.name) return false;
        const detailsDepth = $from.depth - 1;
        const detailsPos = $from.before(detailsDepth);
        const details = $from.node(detailsDepth);
        const contentStart = $from.after() + 1;
        return editor.chain()
          .command(({ tr }) => {
            if (!details.attrs.open) tr.setNodeMarkup(detailsPos, undefined, { ...details.attrs, open: true });
            return true;
          })
          .setTextSelection(contentStart + 1)
          .run();
      },
    };
  },
});

export const DetailsContent = Node.create({
  name: 'detailsContent',
  content: 'block+',
  defining: true,
  selectable: false,
  parseHTML() { return [{ tag: 'div[data-details-content]' }, { tag: 'details > div' }]; },
  renderHTML({ HTMLAttributes }) {
    return ['div', mergeAttributes(HTMLAttributes, { class: 'kbw-toggle-content', 'data-details-content': '' }), 0];
  },
});

export const Details = Node.create({
  name: 'details',
  group: 'block',
  content: 'detailsSummary detailsContent',
  defining: true,
  isolating: true,
  addAttributes() {
    return {
      open: {
        default: true,
        parseHTML: (element: HTMLElement) => element.hasAttribute('open'),
        renderHTML: (attrs: Record<string, unknown>) => (attrs.open ? { 'data-open': 'true' } : { 'data-open': 'false' }),
      },
    };
  },
  parseHTML() { return [{ tag: 'details' }]; },
  renderHTML({ HTMLAttributes }) { return ['div', mergeAttributes(HTMLAttributes, { class: 'kbw-toggle' }), 0]; },
  addNodeView() {
    return ({ node, getPos, editor }) => {
      let current = node;
      const dom = document.createElement('div');
      dom.className = 'kbw-toggle';
      dom.dataset.open = String(Boolean(node.attrs.open));
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'kbw-toggle-button';
      button.contentEditable = 'false';
      const label = () => button.setAttribute('aria-label', current.attrs.open ? 'Collapse toggle' : 'Expand toggle');
      label();
      button.addEventListener('mousedown', (event) => {
        event.preventDefault();
        const pos = typeof getPos === 'function' ? getPos() : undefined;
        if (typeof pos !== 'number' || !editor.isEditable) return;
        editor.view.dispatch(editor.view.state.tr.setNodeMarkup(pos, undefined, { ...current.attrs, open: !current.attrs.open }));
      });
      const contentDOM = document.createElement('div');
      contentDOM.className = 'kbw-toggle-body';
      dom.append(button, contentDOM);
      return {
        dom, contentDOM,
        update: (next) => {
          if (next.type !== current.type) return false;
          current = next;
          dom.dataset.open = String(Boolean(next.attrs.open));
          label();
          return true;
        },
        stopEvent: (event) => event.target instanceof globalThis.Node && button.contains(event.target),
        ignoreMutation: (mutation) => mutation.type !== 'selection' && button.contains(mutation.target),
      };
    };
  },
  addInputRules() {
    // ">> " at the start of an empty line inserts a toggle.
    return [new InputRule({
      find: /^>>\s$/,
      handler: ({ range, chain }) => { chain().deleteRange(range).run(); insertToggle(this.editor as unknown as Editor); },
    })];
  },
});

/** Insert a toggle and put the cursor in its (empty) summary. */
export function insertToggle(editor: Editor): boolean {
  const from = editor.state.selection.from;
  if (!editor.chain().focus().insertContent(toggleJson('')).run()) return false;
  const doc = editor.state.doc;
  let at: number | null = null;
  doc.nodesBetween(Math.max(0, from - 2), Math.min(doc.content.size, from + 6), (node, pos) => {
    if (at === null && node.type.name === 'details') at = pos;
    return at === null;
  });
  if (at !== null) editor.commands.setTextSelection((at as number) + 2);
  return true;
}

export const QUIET_BLOCKS = [Callout, Details, DetailsSummary, DetailsContent];

/** A mention-style internal link: page links go to the L1 notebook, task links to the task. */
export const pageHref = (rootId: string, pageId: string) =>
  '/app/n/' + encodeURIComponent(rootId) + '/notes?page=' + encodeURIComponent(pageId);
export const taskHref = (taskId: string) => '/app/n/' + encodeURIComponent(taskId) + '/overview';
