import { createPortal } from 'react-dom';
import { useCallback, useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import { EditorContent, useEditor, type JSONContent, type Editor } from '@tiptap/react';
import { Node, Mark, Extension, mergeAttributes } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { TableKit, TableCell, TableHeader, TableRow } from '@tiptap/extension-table';
import { TableMap, CellSelection } from '@tiptap/pm/tables';
import { Image } from '@tiptap/extension-image';
import { NodeSelection, TextSelection, Plugin } from '@tiptap/pm/state';
import { Fragment, Slice } from '@tiptap/pm/model';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { TaskList } from '@tiptap/extension-task-list';
import { TaskItem } from '@tiptap/extension-task-item';
import { Highlight } from '@tiptap/extension-highlight';
import { Placeholder } from '@tiptap/extension-placeholder';
import DOMPurify from 'dompurify';
import { get, getJson, post, postBinary } from '../../lib/api';
import { activateNoteLink, checkImage, uploadNoteImage } from '../../lib/noteHtml';
import { ModalDialog } from '../ModalDialog';
import { OpenNativeFile } from '../preview/OpenNativeFile';
import { safeName } from '../../lib/fileHub';
import { CALLOUT_LABEL, CALLOUT_TONES, QUIET_BLOCKS, calloutJson, insertToggle, pageHref, taskHref,
  type CalloutTone } from './quietBlocks';
import { BORDER_COLORS, BORDER_STYLES, BORDER_WIDTHS, BORDER_SIDES,
  borderCellAttributes, isBorderToken, makeBorderToken, setTableBorders,
  type BorderScope, type BorderPlacement, type BorderStyle, type BorderWidth,
  type BorderColor } from './tableBorders';

interface Props {
  pageId: string;
  nodeId: string;
  nodeKind: string;
  initialHtml: string;
  initialJson?: JSONContent;
  targetBlockId?: string | null;
  onReady: (json: JSONContent) => void;
  onChange: (json: JSONContent) => void;
  toolbarTarget: HTMLElement | null;
  onBusyChange?: (busy:boolean)=>void;
  eventMode?:boolean;
  /** L1 project of the notebook: scope for @page and #task links. */
  projectId?: string;
  /** Older HTML page that the rich editor cannot represent without losing content. */
  onLegacyLoss?: () => void;
  /** Current content as HTML (used when an older page keeps its HTML format). */
  onHtmlChange?: (html: string) => void;
}
/** Text, pictures, links and colors of an HTML fragment (same rules as the server's upgrade check). */
export function htmlSignature(html: string) {
  const t = document.createElement('template');
  t.innerHTML = html;
  return {
    text: (t.content.textContent ?? '').replace(/\s+/g, ''),
    images: Array.from(t.content.querySelectorAll('img')).map((i) => i.getAttribute('src') ?? ''),
    links: Array.from(t.content.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') ?? ''),
    colors: Array.from(t.content.querySelectorAll('span[class^="note-color-"]')).map((x) => x.getAttribute('class') ?? ''),
  };
}
export function upgradeLosesContent(source: string, target: string): boolean {
  const a = htmlSignature(source), b = htmlSignature(target);
  const subset = (x: string[], y: string[]) => x.every((v) => y.includes(v));
  return !(b.text.includes(a.text) && subset(a.images, b.images) && subset(a.links, b.links) && subset(a.colors, b.colors));
}
type TriggerKind = 'slash' | 'page' | 'task';
interface Trigger { kind: TriggerKind; query: string; from: number; to: number; x: number; y: number }
interface MenuItem { key: string; label: string; hint?: string; icon: string; run: () => void }
const TRIGGERS: { kind: TriggerKind; pattern: RegExp }[] = [
  { kind: 'slash', pattern: /(?:^|\s)\/([\p{L}\p{N}-]{0,24})$/u },
  { kind: 'page', pattern: /(?:^|\s)@([^\s@]{0,40})$/u },
  { kind: 'task', pattern: /(?:^|\s)#([^\s#]{0,40})$/u },
];
type HeadingEntry = { id: string; level: number; title: string };
type Attachment = { refId: string; fileId: string; name: string; kind: string; policy: string; pinnedRevision?: number };
type HubFile = { id: string; name?: string; path?: string; revision: number; size?: number };

const filePattern = /^file_[0-9a-f]{32}$/;
export const TABLE_BACKGROUNDS = ['none', 'blue', 'green', 'amber', 'rose', 'purple', 'slate'] as const;
export type TableBackground = typeof TABLE_BACKGROUNDS[number];
export type TableColorScope = 'cell' | 'row' | 'column';

const coloredCellAttributes = {
  ...borderCellAttributes,
  background: {
    default: null,
    parseHTML: (element: HTMLElement) => {
      const value = element.getAttribute('data-kbw-bg');
      return TABLE_BACKGROUNDS.some(token => token !== 'none' && token === value) ? value : null;
    },
    renderHTML: (attrs: Record<string, unknown>) =>
      TABLE_BACKGROUNDS.some(token => token !== 'none' && token === attrs.background)
        ? { 'data-kbw-bg': attrs.background as string } : {},
  },
};
const ColoredCell = TableCell.extend({
  addAttributes() { return { ...this.parent?.(), ...coloredCellAttributes }; },
});
const ColoredHeader = TableHeader.extend({
  addAttributes() { return { ...this.parent?.(), ...coloredCellAttributes }; },
});
export const MIN_ROW_HEIGHT = 28;
export const MAX_ROW_HEIGHT = 800;
const ResizableRow = TableRow.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      height: {
        default: null,
        parseHTML: (element: HTMLElement) => {
          const raw = element.getAttribute('data-kbw-row-height') || element.getAttribute('height');
          const n = Number(raw);
          return raw && Number.isInteger(n) && n >= MIN_ROW_HEIGHT && n <= MAX_ROW_HEIGHT ? n : null;
        },
        renderHTML: (attrs: Record<string, unknown>) => {
          const n = attrs.height;
          return typeof n === 'number' && Number.isInteger(n) &&
            n >= MIN_ROW_HEIGHT && n <= MAX_ROW_HEIGHT
            ? { height: String(n), 'data-kbw-row-height': String(n) } : {};
        },
      },
    };
  },
});
/** Revision-safe row sizing. No arbitrary CSS or mutation of adjacent table rows. */
export function setTableRowHeight(editor: Editor, pos: number, height: number): boolean {
  if (!Number.isInteger(height) || height < MIN_ROW_HEIGHT || height > MAX_ROW_HEIGHT)
    return false;
  const node = editor.state.doc.nodeAt(pos);
  if (!node || node.type.name !== 'tableRow' || node.attrs.height === height) return false;
  editor.view.dispatch(editor.state.tr.setNodeMarkup(pos, undefined, { ...node.attrs, height }));
  return true;
}


/** Apply a semantic shade to the focused cell, full logical row or column.
 * TableMap handles merged cells without recoloring unrelated tables.
 */
export function colorTableSelection(editor: Editor, scope: TableColorScope, color: TableBackground): boolean {
  if (!TABLE_BACKGROUNDS.includes(color)) return false;
  const selection = editor.state.selection;
  const anchor = selection instanceof CellSelection ? selection.$anchorCell : selection.$from;
  let tableDepth = -1, cellDepth = -1;
  for (let depth = anchor.depth; depth > 0; depth--) {
    const kind = anchor.node(depth).type.name;
    if (cellDepth < 0 && (kind === 'tableCell' || kind === 'tableHeader')) cellDepth = depth;
    if (kind === 'table') { tableDepth = depth; break; }
  }
  if (tableDepth < 0 || (cellDepth < 0 && !(selection instanceof CellSelection))) return false;
  const table = anchor.node(tableDepth);
  const tableStart = anchor.start(tableDepth);
  const activeCellPos = selection instanceof CellSelection ? selection.$anchorCell.pos : anchor.before(cellDepth);
  const map = TableMap.get(table);
  const rect = map.findCell(activeCellPos - tableStart);
  const relativePositions = new Set<number>();
  if (scope === 'cell') {
    if (selection instanceof CellSelection) {
      selection.forEachCell((_node, pos) => {
        if (pos >= tableStart && pos < tableStart + table.content.size)
          relativePositions.add(pos - tableStart);
      });
    } else relativePositions.add(activeCellPos - tableStart);
  } else if (scope === 'row') {
    for (let col = 0; col < map.width; col++) relativePositions.add(map.map[rect.top * map.width + col]!);
  } else {
    for (let row = 0; row < map.height; row++) relativePositions.add(map.map[row * map.width + rect.left]!);
  }
  const tr = editor.state.tr;
  for (const offset of relativePositions) {
    const pos = tableStart + offset;
    const node = tr.doc.nodeAt(pos);
    if (!node || (node.type.name !== 'tableCell' && node.type.name !== 'tableHeader')) continue;
    const background = color === 'none' ? null : color;
    if (node.attrs.background !== background)
      tr.setNodeMarkup(pos, undefined, { ...node.attrs, background });
  }
  if (!tr.docChanged) return false;
  editor.view.dispatch(tr);
  return true;
}

const BlockId = Extension.create({
  name: 'kbwOutlineBlockId',
  addGlobalAttributes() {
    return [{
      types: ['heading'],
      attributes: {
        blockId: {
          default: null,
          parseHTML: (element: HTMLElement) => element.getAttribute('data-block-id'),
          renderHTML: (attrs: Record<string, unknown>) =>
            attrs.blockId ? { 'data-block-id': String(attrs.blockId) } : {},
        },
      },
    }];
  },
});

const NOTE_COLOR_TOKENS=['note-color-blue','note-color-green','note-color-red',
  'note-color-amber','note-color-purple'] as const;
const NoteColor=Mark.create({
  name:'noteColor',
  addAttributes(){return {token:{default:null,
    parseHTML:(element:HTMLElement)=>NOTE_COLOR_TOKENS.find(t=>element.classList.contains(t))??null,
    renderHTML:(attrs:Record<string,unknown>)=>NOTE_COLOR_TOKENS.includes(
      attrs.token as typeof NOTE_COLOR_TOKENS[number])?{class:String(attrs.token)}:{},
  }};},
  parseHTML(){return NOTE_COLOR_TOKENS.map(token=>({tag:'span.'+token}));},
  renderHTML({HTMLAttributes}){return ['span',mergeAttributes(HTMLAttributes),0];},
});

const FileAttachment = Node.create({
  name: 'fileAttachment',
  group: 'block',
  atom: true,
  selectable: true,
  draggable: true,
  addAttributes() {
    return {
      refId: { default: null },
      fileId: { default: null },
      name: { default: '' },
      kind: { default: 'file' },
      policy: { default: 'latest' },
      pinnedRevision: { default: null },
      mime: { default: '' },
    };
  },
  parseHTML() { return [{ tag: 'div[data-kbw-attachment]' }]; },
  renderHTML({ HTMLAttributes }) {
    const name = String(HTMLAttributes.name || 'Attachment');
    const kind = HTMLAttributes.kind === 'email' ? '✉' : '▣';
    return ['div', mergeAttributes(HTMLAttributes, {
      'data-kbw-attachment': 'true',
      'class': 'kbw-v35-attachment-node',
      'contenteditable': 'false',
      'role': 'button',
      'tabindex': '0',
      'aria-label': 'Open attachment: '+name,
      'title': 'Click to open; Alt-click to select for editing',
    }), kind + '  ' + name];
  },
});

export function imageWidth(value: unknown): number | null {
  const n = typeof value === 'string' && /^\d{2,4}$/.test(value) ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= 40 && n <= 2400 ? n : null;
}

export function moveSelectedImage(editor: Editor, direction: -1 | 1): boolean {
  const { selection, tr } = editor.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return false;
  const { $from, node, from } = selection;
  const index = $from.index(), parent = $from.parent;
  const sibling = index + direction;
  if (sibling < 0 || sibling >= parent.childCount) return false;
  const other = parent.child(sibling);
  const start = direction < 0 ? from - other.nodeSize : from;
  const end = direction < 0 ? from + node.nodeSize : from + node.nodeSize + other.nodeSize;
  const replacement = Fragment.fromArray(direction < 0 ? [node, other] : [other, node]);
  if (!parent.canReplace(Math.min(index, sibling), Math.max(index, sibling) + 1,replacement)) return false;
  tr.replaceWith(start, end, replacement);
  tr.setSelection(NodeSelection.create(tr.doc, direction < 0 ? start : start + other.nodeSize));
  editor.view.dispatch(tr);
  return true;
}

// Keep the image anchored to a document block, but allow text in subsequent
// paragraphs to occupy the same vertical area. No absolute positioning.
export function writeBesideImage(editor: Editor): boolean {
  const { selection, tr, schema } = editor.state;
  if (!(selection instanceof NodeSelection) || selection.node.type.name !== 'image') return false;
  const { $from, node, to } = selection;
  const side = node.attrs.wrap === 'right' || node.attrs.align === 'right' ? 'right' : 'left';
  const index = $from.index()+1;
  if (index >= $from.parent.childCount || $from.parent.child(index).type.name !== 'paragraph') {
    const paragraph = schema.nodes.paragraph!.create();
    if (!$from.parent.canReplaceWith(index,index,paragraph.type)) return false;
    tr.insert(to,paragraph);
  }
  // Existing full-row pictures can become writable beside the image in one action.
  tr.setNodeMarkup(selection.from,undefined,{...node.attrs,align:side,wrap:side});
  tr.setSelection(TextSelection.create(tr.doc,to+1));
  editor.view.dispatch(tr);
  editor.view.focus();
  return true;
}

// Internal image dragging is a move of a stable reference, never a clipboard copy.
// Track the source independently of the current selection and browser copy modifiers.
const imageDrags = new WeakMap<EditorView,string>();
export function moveImageToPosition(view: EditorView, refId: string, destination: number): boolean {
  const {doc,tr} = view.state;
  let source = -1;
  doc.descendants((node,pos)=>{if(node.type.name==='image' && node.attrs.refId===refId) source=pos;});
  const image = source>=0 ? doc.nodeAt(source) : null;
  if (!image || destination<0 || destination>doc.content.size) return false;
  const slice = new Slice(Fragment.from(image),0,0);
  const target = dropPoint(doc,destination,slice);
  if (target===null || (target>=source && target<=source+image.nodeSize)) return false;
  // One transaction: delete the exact original, then insert the same node at the mapped location.
  tr.delete(source,source+image.nodeSize);
  const mapped = dropPoint(tr.doc,tr.mapping.map(target),slice);
  if (mapped===null) return false;
  const $target=tr.doc.resolve(mapped);
  if ($target.textOffset || !$target.parent.canReplaceWith($target.index(),$target.index(),image.type,image.marks)) return false;
  tr.insert(mapped,image);
  if (tr.doc.eq(doc)) return false;
  tr.setSelection(NodeSelection.create(tr.doc,mapped));
  view.dispatch(tr.setMeta('uiEvent','drop'));
  view.focus();
  return true;
}

const ResizableImage = Image.extend({
  addProseMirrorPlugins() {
    return [new Plugin({props:{handleDOMEvents:{
      dragover(view,event){
        if (!imageDrags.has(view)) return false;
        event.preventDefault();
        if(event.dataTransfer) event.dataTransfer.dropEffect='move';
        return true;
      },
      drop(view,event){
        const refId=imageDrags.get(view);
        if(!refId) return false;
        // Consume even invalid/self drops: never fall back to HTML insertion.
        event.preventDefault();
        imageDrags.delete(view);view.dragging=null;
        const target=view.posAtCoords({left:event.clientX,top:event.clientY});
        if(target) moveImageToPosition(view,refId,target.pos);
        return true;
      },
      dragend(view){imageDrags.delete(view);return false;},
    }}})];
  },
  addNodeView() {
    return ({node, getPos, editor}) => {
      let current = node;
      const dom = document.createElement('div');
      dom.className = 'kbw-note-image';
      dom.title = 'Drag picture to move it. Select for layout and resize.';
      dom.contentEditable = 'false';
      const frame = document.createElement('span');
      frame.className = 'kbw-note-image-frame';
      const img = document.createElement('img');
      img.draggable = true;
      const handle = document.createElement('button');
      handle.type = 'button';
      handle.className = 'kbw-note-image-resize';
      handle.title = 'Drag to resize proportionally';
      handle.setAttribute('aria-label', 'Drag to resize image');
      handle.tabIndex = -1;
      frame.append(img, handle); dom.append(frame);
      const sync = () => {
        for (const key of ['src','alt','title'] as const) {
          const value = current.attrs[key];
          if (typeof value === 'string') img.setAttribute(key,value); else img.removeAttribute(key);
        }
        const wrap = ['left','right'].includes(current.attrs.wrap) ? current.attrs.wrap : null;
        dom.dataset.align = wrap || (['left','right'].includes(current.attrs.align) ? current.attrs.align : 'center');
        if (wrap) dom.dataset.wrap = wrap; else delete dom.dataset.wrap;
        const width = imageWidth(current.attrs.width);
        if (width) img.setAttribute('width',String(width)); else img.removeAttribute('width');
        img.style.removeProperty('width');
      };
      sync();
      let cancel: (()=>void) | null = null;
      const select = () => {
        const pos = getPos();
        if (typeof pos === 'number') editor.commands.setNodeSelection(pos);
      };
      img.addEventListener('click',event=>{event.preventDefault();event.stopPropagation();select();});
      dom.addEventListener('dragstart',event=>{
        if (!editor.isEditable || !current.attrs.refId || event.target===handle) return;
        imageDrags.set(editor.view,current.attrs.refId);
        select();
      });
      dom.addEventListener('dragend',()=>imageDrags.delete(editor.view));
      handle.addEventListener('pointerdown',event=>{
        if (event.button !== 0 || !editor.isEditable) return;
        event.preventDefault(); event.stopPropagation(); cancel?.(); select();
        const initial = img.getBoundingClientRect().width;
        if (!initial) return;
        const x = event.clientX, pointerId = event.pointerId;
        const parent = dom.parentElement;
        const style = parent ? getComputedStyle(parent) : null;
        const available = parent?.clientWidth ? parent.clientWidth -
          (parseFloat(style?.paddingLeft || '0') || 0) -
          (parseFloat(style?.paddingRight || '0') || 0) : 2400;
        const max = Math.min(2400,Math.max(40,Math.floor(available*(dom.dataset.wrap ? .65 : 1))));
        let width = Math.max(40,Math.min(max,Math.round(initial)));
        const move = (e: PointerEvent) => {
          if (e.pointerId !== pointerId) return;
          const factor = dom.dataset.align === 'center' ? 2 : dom.dataset.align === 'right' ? -1 : 1;
          width = Math.max(40,Math.min(max,Math.round(initial + (e.clientX-x)*factor)));
          img.style.width = width+'px';
        };
        const finish = (e: PointerEvent) => {
          if (e.pointerId !== pointerId) return;
          cancel?.();
          if (e.type !== 'pointerup' || Math.abs(e.clientX-x)<2) return;
          const pos = getPos();
          if (typeof pos === 'number' && editor.state.doc.nodeAt(pos)?.attrs.refId === current.attrs.refId)
            editor.chain().setNodeSelection(pos).updateAttributes('image',{width,height:null}).run();
        };
        const cleanup = () => {
          window.removeEventListener('pointermove',move);
          window.removeEventListener('pointerup',finish);
          window.removeEventListener('pointercancel',finish);
          img.style.removeProperty('width'); cancel = null;
        };
        cancel = cleanup;
        window.addEventListener('pointermove',move);
        window.addEventListener('pointerup',finish);
        window.addEventListener('pointercancel',finish);
      });
      return {dom, update(updated) {
        if (updated.type !== current.type) return false;
        current = updated; sync(); return true;
      }, selectNode(){dom.classList.add('ProseMirror-selectednode');},
      deselectNode(){dom.classList.remove('ProseMirror-selectednode');},
      stopEvent(event){return event.target === handle;},
      ignoreMutation(){return true;}, destroy(){cancel?.();}};
    };
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      refId: { default: null, parseHTML: (el: HTMLElement) => el.getAttribute('data-kbw-ref'),
        renderHTML: (attrs: Record<string, unknown>) => attrs.refId ? { 'data-kbw-ref': String(attrs.refId) } : {} },
      width: { default: null, parseHTML: (el: HTMLElement) => imageWidth(el.getAttribute('width')),
        renderHTML: (attrs: Record<string, unknown>) => imageWidth(attrs.width) ? { width: String(attrs.width) } : {} },
      align: { default: 'center', parseHTML: (el: HTMLElement) => ['left','right'].includes(el.getAttribute('data-align') || '') ? el.getAttribute('data-align') : 'center',
        renderHTML: (attrs: Record<string, unknown>) => ({ 'data-align': String(attrs.align || 'center') }) },
      wrap: { default: null,
        parseHTML: (el: HTMLElement) => ['left','right'].includes(el.getAttribute('data-wrap')||'') ? el.getAttribute('data-wrap') : null,
        renderHTML: (attrs: Record<string, unknown>) => ['left','right'].includes(String(attrs.wrap)) ? {'data-wrap':String(attrs.wrap)} : {} },
      caption: { default: '', parseHTML: (el: HTMLElement) => el.getAttribute('data-caption'),
        renderHTML: (attrs: Record<string, unknown>) => attrs.caption ? { 'data-caption': String(attrs.caption) } : {} },
    };
  },
});

export const EXTENSIONS = [
  StarterKit.configure({ heading: { levels: [1, 2, 3, 4, 5] },
    link: { openOnClick: false, autolink: true } }),
  BlockId,
  TableKit.configure({
    tableCell: false, tableHeader: false, tableRow: false,
    table: { resizable: true, cellMinWidth: 64, handleWidth: 8, lastColumnResizable: true },
  }),
  ColoredCell,
  ColoredHeader,
  ResizableRow,
  TaskList,
  TaskItem.configure({ nested: true }),
  ResizableImage.configure({ allowBase64: false }),
  FileAttachment,
  Highlight.configure({ multicolor: false }),
  NoteColor,
  ...QUIET_BLOCKS,
  Placeholder.configure({ placeholder: 'Write here…  / for blocks · @ to link a page · # to link a task' }),
];

const fileUrl = (id: string, revision?: number) =>
  '/api/file-hub/file?id=' + encodeURIComponent(id) +
  (revision ? '&revision=' + revision : '') + '&mode=download';

const newId = (prefix: string) => {
  if(typeof crypto.randomUUID==='function')return prefix+crypto.randomUUID().replace(/-/g,'');
  const bytes=new Uint8Array(16);crypto.getRandomValues(bytes);
  return prefix+Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
};
function ensureCanonicalIds(editor:Editor):boolean {
  const transaction=editor.state.tr;
  const headings=new Set<string>();
  const refs=new Set<string>();
  editor.state.doc.descendants((node,pos)=>{
    if(node.type.name==='heading'){
      let id=typeof node.attrs.blockId==='string'?node.attrs.blockId:'';
      if(!/^blk_[a-zA-Z0-9_-]{8,64}$/.test(id)||headings.has(id)){
        id=newId('blk_');transaction.setNodeMarkup(pos,undefined,{...node.attrs,blockId:id});
      }
      headings.add(id);
    }else if(node.type.name==='image'||node.type.name==='fileAttachment'){
      let id=typeof node.attrs.refId==='string'?node.attrs.refId:'';
      if(!/^ref_[a-zA-Z0-9_-]{8,64}$/.test(id)||refs.has(id)){
        id=newId('ref_');transaction.setNodeMarkup(pos,undefined,{...node.attrs,refId:id});
      }
      refs.add(id);
    }
  });
  if(transaction.docChanged){editor.view.dispatch(transaction);return true;}
  return false;
}
export function editOutlineSubtree(
  editor:Editor,blockId:string,action:'up'|'down'|'indent'|'outdent',
):boolean {
  const doc=editor.state.doc;
  const blocks=Array.from({length:doc.childCount},(_,i)=>doc.child(i));
  const heading=(i:number)=>blocks[i]?.type.name==='heading'?Number(blocks[i]!.attrs.level):null;
  const at=blocks.findIndex(node=>node.type.name==='heading'&&node.attrs.blockId===blockId);
  if(at<0)return false;
  const level=heading(at)!;
  let end=at+1;
  while(end<blocks.length&&(heading(end)===null||heading(end)!>level))end++;
  const previous=()=>{
    for(let i=at-1;i>=0;i--){
      const n=heading(i);
      if(n===level)return i;
      if(n!==null&&n<level)break;
    }
    return -1;
  };
  if(action==='indent'||action==='outdent'){
    if(action==='indent'&&previous()<0)return false;
    if(action==='outdent'&&level<=1)return false;
    const delta=action==='indent'?1:-1;
    let pos=0;
    const positions=blocks.map(node=>{const current=pos;pos+=node.nodeSize;return current;});
    const transaction=editor.state.tr;
    for(let i=at;i<end;i++){
      const n=heading(i);
      if(n!==null){
        if(n+delta<1||n+delta>5)return false;
        transaction.setNodeMarkup(positions[i]!,undefined,{
          ...blocks[i]!.attrs,level:n+delta,
        });
      }
    }
    if(transaction.docChanged)editor.view.dispatch(transaction);
    return transaction.docChanged;
  }
  let replacement;
  if(action==='up'){
    const before=previous();
    if(before<0)return false;
    replacement=[...blocks.slice(0,before),...blocks.slice(at,end),
      ...blocks.slice(before,at),...blocks.slice(end)];
  }else{
    const sibling=end;
    if(sibling>=blocks.length||heading(sibling)!==level)return false;
    let following=sibling+1;
    while(following<blocks.length&&(heading(following)===null||heading(following)!>level))following++;
    replacement=[...blocks.slice(0,at),...blocks.slice(sibling,following),
      ...blocks.slice(at,end),...blocks.slice(following)];
  }
  editor.view.dispatch(editor.state.tr.replaceWith(0,doc.content.size,replacement));
  return true;
}
/** Drag/drop reorders a complete heading subtree only within the same parent.
 * Cross-parent movement must use the explicit indent/outdent controls.
 */
export function dragOutlineBefore(editor:Editor,sourceId:string,targetId:string):boolean {
  if(sourceId===targetId)return false;
  const siblings=new Map<string,{level:number;parent:string|null}>();
  const stack:{id:string;level:number}[]=[];
  editor.state.doc.descendants(node=>{
    if(node.type.name!=='heading')return;
    const id=node.attrs.blockId as string;
    const level=node.attrs.level as number;
    while(stack.length&&stack[stack.length-1]!.level>=level)stack.pop();
    siblings.set(id,{level,parent:stack[stack.length-1]?.id||null});
    stack.push({id,level});
  });
  const source=siblings.get(sourceId),target=siblings.get(targetId);
  if(!source||!target||source.level!==target.level||source.parent!==target.parent)return false;
  const order=[...siblings.entries()]
    .filter(([,entry])=>entry.level===source.level&&entry.parent===source.parent)
    .map(([id])=>id);
  const from=order.indexOf(sourceId),to=order.indexOf(targetId);
  const steps=from>to?from-to:Math.max(0,to-from-1);
  const direction=from>to?'up':'down';
  let changed=false;
  for(let i=0;i<steps;i++){
    if(!editOutlineSubtree(editor,sourceId,direction))break;
    changed=true;
  }
  return changed;
}
function collectHeadings(editor: Editor): HeadingEntry[] {
  const result: HeadingEntry[] = [];
  editor.state.doc.descendants(node => {
    if (node.type.name === 'heading' && node.attrs.blockId) {
      result.push({ id: node.attrs.blockId as string, level: node.attrs.level as number,
        title: node.textContent || 'Untitled outline' });
    }
  });
  return result;
}
function collectAttachments(doc: JSONContent): Attachment[] {
  const all: Attachment[] = [];
  const walk = (n: JSONContent) => {
    if (n.type === 'fileAttachment' && n.attrs &&
      typeof n.attrs.fileId === 'string' && filePattern.test(n.attrs.fileId)) {
      all.push({
        refId: String(n.attrs.refId || ''), fileId: n.attrs.fileId,
        name: String(n.attrs.name || 'Attachment'), kind: String(n.attrs.kind || 'file'),
        policy: String(n.attrs.policy || 'latest'),
        pinnedRevision: Number.isInteger(n.attrs.pinnedRevision) ? n.attrs.pinnedRevision : undefined,
      });
    }
    n.content?.forEach(walk);
  };
  walk(doc);
  return all;
}

/** Non-destructive conversion: no remote image, script, iframe or arbitrary CSS survives paste. */
export function safeStructuredPaste(raw: string): string {
  const clean = DOMPurify.sanitize(raw, {
    ALLOWED_TAGS: ['p','div','br','b','strong','em','i','u','s','a','h1','h2','h3','h4','h5',
      'blockquote','ul','ol','li','table','thead','tbody','tr','th','td','pre','code','img','hr','span'],
    ALLOWED_ATTR: ['href','src','alt','title','rowspan','colspan','data-kbw-bg',
      ...BORDER_SIDES.map(side=>'data-kbw-border-'+side),
      'height','data-kbw-row-height','width','colwidth','data-align','data-wrap'],
    FORBID_TAGS: ['script','style','iframe','object','embed','svg','form'],
    // DOMPurify blocks new data-kbw-border-* attrs when false; prune unknown data-* below.
    ALLOW_DATA_ATTR: true,
    ALLOW_ARIA_ATTR: false,
  });
  const template = document.createElement('template');
  template.innerHTML = String(clean);
  template.content.querySelectorAll('[data-kbw-bg]').forEach(element => {
    const value = element.getAttribute('data-kbw-bg');
    if (!['td','th'].includes(element.tagName.toLowerCase()) ||
        !TABLE_BACKGROUNDS.some(token => token !== 'none' && token === value))
      element.removeAttribute('data-kbw-bg');
  });
  template.content.querySelectorAll('*').forEach(element => {
    for(const attr of Array.from(element.attributes)){
      if(attr.name.startsWith('data-') && !['data-kbw-bg','data-kbw-row-height','data-align','data-wrap',
        ...BORDER_SIDES.map(side=>'data-kbw-border-'+side)].includes(attr.name))
        element.removeAttribute(attr.name);
    }
    if(element.tagName.toLowerCase()!=='img' || !['left','center','right'].includes(element.getAttribute('data-align')||'')) element.removeAttribute('data-align');
    if(element.tagName.toLowerCase()!=='img' || !['left','right'].includes(element.getAttribute('data-wrap')||'')) element.removeAttribute('data-wrap');
    if(element.tagName.toLowerCase()!=='tr')
      element.removeAttribute('data-kbw-row-height');
    if(!['td','th'].includes(element.tagName.toLowerCase()))
      element.removeAttribute('data-kbw-bg');
    for(const side of BORDER_SIDES){
      const key='data-kbw-border-'+side;
      if(!['td','th'].includes(element.tagName.toLowerCase()) ||
         !isBorderToken(element.getAttribute(key))) element.removeAttribute(key);
    }
  });
  template.content.querySelectorAll('tr').forEach(row => {
    const a=row.getAttribute('data-kbw-row-height') || row.getAttribute('height');
    if(a && /^[0-9]{2,3}$/.test(a) && Number(a)>=MIN_ROW_HEIGHT && Number(a)<=MAX_ROW_HEIGHT) {
      row.setAttribute('height',a);
      row.setAttribute('data-kbw-row-height',a);
    } else {
      row.removeAttribute('height');
      row.removeAttribute('data-kbw-row-height');
    }
  });
  template.content.querySelectorAll('td,th').forEach(cell => {
    const attr=cell.getAttribute('colwidth');
    if(!attr) {cell.removeAttribute('width');return;}
    const widths=attr.split(',');
    if(widths.length>16 || widths.some(w=>!/^\\d{2,4}$/.test(w) ||
      Number(w)<40 || Number(w)>2400)){
      cell.removeAttribute('colwidth');cell.removeAttribute('width');return;
    }
    cell.setAttribute('width',String(widths.map(Number).reduce((a,b)=>a+b,0)));
  });
  template.content.querySelectorAll('img').forEach(img => {
    if (!/^\/api\/file-hub\/file\?id=file_[0-9a-f]{32}&mode=inline$/.test(img.getAttribute('src') || '')) img.remove();
    if (!imageWidth(img.getAttribute('width'))) img.removeAttribute('width');
    img.removeAttribute('height');
  });
  template.content.querySelectorAll('a').forEach(a => {
    const href = a.getAttribute('href') || '';
    if (!/^https?:\/\/[^\s<>]+$/i.test(href) && !/^mailto:[^\s<>]+$/i.test(href) &&
        !/^#\/[-\w/%?.=&]+$/.test(href) && !/^\/app\/n\/[-\w/%?.=&]+$/.test(href)) a.replaceWith(...Array.from(a.childNodes));
  });
  return template.innerHTML;
}

export function StructuredPageEditor({
  pageId, nodeId, nodeKind, initialHtml, initialJson, targetBlockId, onReady, onChange, toolbarTarget, onBusyChange, eventMode=false,
  projectId, onLegacyLoss, onHtmlChange,
}: Props) {
  const [error, setError] = useState('');
  const [editorReady,setEditorReady]=useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [draggedOutline,setDraggedOutline]=useState<string|null>(null);
  const [attachmentOpen, setAttachmentOpen] = useState(false);
  const [filePickerOpen, setFilePickerOpen] = useState(false);
  const [files, setFiles] = useState<HubFile[]>([]);
  const [outline, setOutline] = useState<HeadingEntry[]>([]);
  const [attachments, setAttachments] = useState<Attachment[]>([]);
  const [busy, setBusy] = useState(false);
  useEffect(()=>{onBusyChange?.(busy);},[busy,onBusyChange]);
  const [uploadStatus, setUploadStatus] = useState('');
  const [menuOpen, setMenuOpen] = useState(false);
  const [tableActive, setTableActive] = useState(false);
  const [tableScope, setTableScope] = useState<TableColorScope>('cell');
  const [borderScope, setBorderScope] = useState<BorderScope>('selection');
  const [borderPlacement, setBorderPlacement] = useState<BorderPlacement>('all');
  const [borderStyle, setBorderStyle] = useState<BorderStyle>('solid');
  const [borderWidth, setBorderWidth] = useState<BorderWidth>(2);
  const [borderColor, setBorderColor] = useState<BorderColor>('default');
  const [borderOpen, setBorderOpen] = useState(false);
  const [tableMenu, setTableMenu] = useState<{x:number;y:number}|null>(null);
  const [trigger, setTrigger] = useState<Trigger | null>(null);
  const [menuIndex, setMenuIndex] = useState(0);
  const [mentionPages, setMentionPages] = useState<{ id: string; title: string; ownerId: string; sourcePath?: string[] }[]>([]);
  const [mentionRoot, setMentionRoot] = useState<string | null>(null);
  const [mentionTasks, setMentionTasks] = useState<{ id: string; title: string; status: string; path: { title: string }[] }[] | null>(null);
  const [calloutTone, setCalloutTone] = useState<CalloutTone | null>(null);
  const triggerRef = useRef<Trigger | null>(null);
  const menuRef = useRef<{ items: MenuItem[]; index: number }>({ items: [], index: 0 });
  const dismissedRef = useRef<number | null>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const [bubble, setBubble] = useState<{x:number;y:number}|null>(null);
  const [selectedImage, setSelectedImage] = useState(false);
  const [selectedImageWrap,setSelectedImageWrap] = useState<string|null>(null);
  const [pagePickerOpen, setPagePickerOpen] = useState(false);
  const [pageOptions,setPageOptions] = useState<{id:string;ownerId:string;sectionId:string;title:string;path?:{id:string;title:string}[]}[]>([]);
  const [pageSearch,setPageSearch]=useState('');
  const [resourcePicker,setResourcePicker]=useState(false);
  const [resourceOptions,setResourceOptions]=useState<{id:string;title:string;ownerId:string;revision:number;pinned:boolean}[]>([]);
  const [resourceSearch,setResourceSearch]=useState('');
  const [resourcePinned,setResourcePinned]=useState(false);
  const [openAttachment,setOpenAttachment]=useState<Attachment|null>(null);
  const [mailPreview,setMailPreview] = useState<{status:string;subject?:string;from?:string;date?:string;body?:string;reason?:string}|null>(null);
  const attachmentRequest=useRef(0);
  const closeAttachment=()=>{attachmentRequest.current++;setOpenAttachment(null);setMailPreview(null);};
  const imgInput = useRef<HTMLInputElement>(null);
  const replaceImageRef = useRef<string|null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  // Remember the Page cursor before the native file picker removes focus.
  const attachmentInsertPos = useRef<number | null>(null);
  const readyRef = useRef(onReady); readyRef.current = onReady;
  const lossRef = useRef(onLegacyLoss); lossRef.current = onLegacyLoss;
  const htmlRef = useRef(onHtmlChange); htmlRef.current = onHtmlChange;
  const initializing = useRef(false);
  const changeRef = useRef(onChange); changeRef.current = onChange;
  const editorRef = useRef<Editor|null>(null);
  const rowDragRef = useRef<null|{cancel:()=>void}>(null);
  const rowHoverRef = useRef<HTMLTableRowElement|null>(null);
  useEffect(()=>()=>{ rowDragRef.current?.cancel(); },[]);
  const [collapsed, setCollapsed] = useState<string[]>(() => {
    try {
      const result = JSON.parse(localStorage.getItem('kbw:v35:outline:'+pageId) || '[]');
      return Array.isArray(result) ? result.filter((item): item is string => typeof item === 'string') : [];
    } catch { return []; }
  });
  const collapsedRef = useRef(collapsed); collapsedRef.current = collapsed;

  const editor = useEditor({
    extensions: EXTENSIONS,
    content: initialJson || initialHtml || '<p></p>',
    immediatelyRender: true,
    editorProps: { attributes: {
      class: 'note-editor kbw-v35-content',
      'aria-label': 'Structured Page body',
      'data-v35-editor': 'true',
    },handleKeyDown: (view,event)=>{
      const open=triggerRef.current;
      if(open&&!event.isComposing){
        const {items,index}=menuRef.current;
        if(event.key==='Escape'){dismissedRef.current=open.from;triggerRef.current=null;setTrigger(null);return true;}
        if(items.length&&(event.key==='ArrowDown'||event.key==='ArrowUp')){
          const next=(index+(event.key==='ArrowDown'?1:-1)+items.length)%items.length;
          menuRef.current={items,index:next};setMenuIndex(next);return true;
        }
        if(items.length&&(event.key==='Enter'||event.key==='Tab')){items[index]?.run();return true;}
      }
      if(event.isComposing||event.key!=='Tab'||event.ctrlKey||event.altKey||event.metaKey)return false;
      const node=view.state.selection.$from.parent;
      if(node.type.name!=='heading'||typeof node.attrs.blockId!=='string')return false;
      const active=editorRef.current;
      const changed=active&&editOutlineSubtree(active,node.attrs.blockId,event.shiftKey?'outdent':'indent');
      if(changed){event.preventDefault();return true;}
      return false;
    }},
    onCreate: ({ editor: instance }) => {
      editorRef.current = instance;
      // Adding missing block/file ids on open is not a user edit: it must not mark the page dirty.
      initializing.current = true;
      try { ensureCanonicalIds(instance); } finally { initializing.current = false; }
      readyRef.current(instance.getJSON());
      htmlRef.current?.(instance.getHTML());
      // An older HTML page opens here directly; if this editor would drop content, hand it back.
      if (!initialJson && initialHtml.trim() && upgradeLosesContent(initialHtml, instance.getHTML())) lossRef.current?.();
      setTableActive(instance.isActive('table'));
      setEditorReady(true);
    },
    onUpdate: ({ editor: instance }) => {
      if(initializing.current)return;
      if(ensureCanonicalIds(instance))return;
      detectTrigger(instance);
      setTableActive(instance.isActive('table'));
      htmlRef.current?.(instance.getHTML());
      changeRef.current(instance.getJSON());
    },
    onTransaction: ({editor:instance})=>{
      const sel=instance.state.selection;
      const image=sel instanceof NodeSelection && sel.node.type.name==='image';
      setSelectedImage(image);
      setSelectedImageWrap(image && ['left','right'].includes(sel.node.attrs.wrap) ? sel.node.attrs.wrap : null);
    },
    onSelectionUpdate: ({editor:instance})=>{
      detectTrigger(instance);
      setCalloutTone(instance.isActive('callout')?(instance.getAttributes('callout').tone as CalloutTone)??'info':null);
      setSelectedImage(instance.state.selection instanceof NodeSelection && instance.state.selection.node.type.name==='image');
      setTableActive(instance.isActive('table'));
      if(!instance.isActive('table'))setTableMenu(null);
      const selected=instance.state.selection;
      if(selected.empty || selected instanceof NodeSelection){setBubble(null);return;}
      const box=window.getSelection()?.rangeCount?window.getSelection()!.getRangeAt(0).getBoundingClientRect():null;
      const holder=instance.view.dom.parentElement?.getBoundingClientRect();
      if(!box||!holder){setBubble(null);return;}
      setBubble({x:Math.max(8,Math.min(box.left-holder.left,holder.width-190)),
        y:Math.max(0,box.top-holder.top-37)});
    },
  });

  const syncOutline = useCallback(() => {
    // Tiptap useEditor may return an Editor instance before EditorContent mounts.
    // Never access editor.view.dom before onCreate confirms the view exists.
    if (!editor || !editorReady || !editor.isInitialized) return;
    const headings = collectHeadings(editor);
    setOutline(headings);
    setAttachments(collectAttachments(editor.getJSON()));
    // Visual-only collapse, never serialized or included in Page Revision.
    const root = editor.view.dom;
    const children = Array.from(root.children) as HTMLElement[];
    const stack: number[] = [];
    for (const child of children) {
      const level = /^H[1-5]$/.test(child.tagName) ? Number(child.tagName[1]) : null;
      if (level !== null) {
        while (stack.length && stack[stack.length-1]! >= level) stack.pop();
      }
      child.classList.toggle('kbw-v35-hidden-block',stack.length>0);
      if (level !== null && collapsedRef.current.includes(child.dataset.blockId || '')) stack.push(level);
    }
  }, [editor,editorReady]);

  useEffect(() => {
    if (!editor || !editorReady) return;
    editor.on('transaction',syncOutline);
    syncOutline();
    return () => { editor.off('transaction',syncOutline); };
  }, [editor,editorReady,syncOutline]);
  useEffect(() => {
    collapsedRef.current = collapsed;
    try { localStorage.setItem('kbw:v35:outline:'+pageId,JSON.stringify(collapsed)); } catch { /* private mode */ }
    syncOutline();
  }, [collapsed,pageId,syncOutline]);

  useEffect(()=>{
    if(!editor||!editorReady||!targetBlockId||!/^blk_[a-zA-Z0-9_-]{8,64}$/.test(targetBlockId))return;
    setCollapsed([]);
    const scroll=()=>{
      const el=editor.view.dom.querySelector('[data-block-id="'+targetBlockId+'"]');
      el?.scrollIntoView({block:'center'});
      el?.classList.add('kbw-v35-target-block');
    };
    const timer=window.setTimeout(scroll,120);
    return ()=>window.clearTimeout(timer);
  },[editor,editorReady,targetBlockId]);
  const images = async (selected: File[]) => {
    if (!editor) return;
    const replacement = replaceImageRef.current; replaceImageRef.current = null;
    setBusy(true);setError('');
    for (const file of selected) {
      const problem = checkImage(file);
      if (problem) { setError(problem.message); continue; }
      try {
        const saved = await uploadNoteImage(nodeId,file);
        let target: number | null = null;
        if (replacement && selected.length===1) editor.state.doc.descendants((node,pos)=>{
          if(node.type.name==='image' && node.attrs.refId===replacement) target=pos;
        });
        if (target!==null) editor.chain().focus().setNodeSelection(target).updateAttributes('image',{src:saved.url,alt:file.name.slice(0,160)}).run();
        else {
          const selection = editor.state.selection;
          const image = {type:'image',attrs:{src:saved.url,alt:file.name.slice(0,160),refId:newId('ref_'),align:'left',wrap:'left'}};
          // Inserting is not replacing: preserve selected attachments and other atomic blocks.
          if (selection instanceof NodeSelection)
            editor.chain().focus().insertContentAt(selection.to,image).run();
          else editor.chain().focus().insertContent(image).run();
        }
      } catch (e) {setError(e instanceof Error?e.message:'Image upload failed');}
    }
    setBusy(false);
  };

  const addNewFiles = async (selected: File[]) => {
    if (!editor || !selected.length) return;
    let insertPos = attachmentInsertPos.current ?? editor.state.selection.from;
    attachmentInsertPos.current = null;
    setBusy(true);setError('');setUploadStatus('');
    const failures:string[] = [];
    let inserted = 0;
    for (const [index,file] of selected.entries()) {
      setUploadStatus('Uploading '+(index+1)+'/'+selected.length+': '+file.name);
      if (file.size > 100*1024*1024 || !file.size) {
        failures.push(file.name+': attachment must be 1–100 MB');continue;
      }
      const operationId = newId('op_');
      const query = new URLSearchParams({notePageId:pageId,operationId,name:safeName(file.name)});
      try {
        const saved = await postBinary<{fileId:string}>(
          '/api/file-hub/upload?'+query.toString(),file,'application/octet-stream',
          {timeoutMs:300_000});
        if (!filePattern.test(saved.fileId)) throw new Error('Upload response did not contain a valid File ID');
        const kind = /\.(eml|msg)$/i.test(file.name) ? 'email' : 'file';
        const at = Math.max(0,Math.min(insertPos,editor.state.doc.content.size));
        const insertedInPage = editor.chain().focus().setTextSelection(at).insertContent({
          type:'fileAttachment',
          attrs:{refId:newId('ref_'),fileId:saved.fileId,name:file.name,kind,
            policy:kind==='email'?'pinned':'latest',pinnedRevision:kind==='email'?1:null,
            mime:file.type||''},
        }).run();
        if (!insertedInPage) throw new Error('File uploaded but could not be inserted; use Attach Existing to recover it');
        insertPos = editor.state.selection.from;
        inserted++;
      } catch (e) {
        failures.push(file.name+': '+(e instanceof Error?e.message:'Upload failed')+
          ' (check Attach Existing for recoverable uploads)');
      }
    }
    setBusy(false);
    setUploadStatus(inserted ? inserted+' attachment'+(inserted===1?'':'s')+
      ' inserted at the cursor. Waiting for Page auto-save.' : '');
    if (failures.length) setError(failures.join(' · '));
  };

  const openAttachmentChooser = () => {
    if (!editor) {setError('Page editor is not ready.');return;}
    attachmentInsertPos.current = editor.state.selection.from;
    setError('');setUploadStatus('');setMenuOpen(false);closeTrigger();
    fileInput.current?.click();
  };

  const attachExisting = async () => {
    setFilePickerOpen(true);setError('');
    try {
      const [linked,staged] = await Promise.all([
        getJson<{files?:HubFile[]}|HubFile[]>(
          '/api/file-hub/linked?type='+encodeURIComponent(nodeKind)+'&id='+encodeURIComponent(nodeId)),
        get<{items:HubFile[]}>('notebook-v35-staged',{id:nodeId,page:pageId}),
      ]);
      const existing=Array.isArray(linked)?linked:(linked.files||[]);
      const readable=(file:HubFile):HubFile=>({...file,name:file.name||file.path?.split('/').pop()||file.id});
      setFiles([...staged.items.map(readable),
        ...existing.filter(file=>!staged.items.some(s=>s.id===file.id)).map(readable)]);
    } catch (e) {
      setError(e instanceof Error?e.message:'Cannot retrieve File Hub references');
    }
  };

  const linkExisting = (file: HubFile) => {
    if (!editor || !filePattern.test(file.id)) return;
    editor.chain().focus().insertContent({
      type:'fileAttachment',attrs:{
        refId:newId('ref_'),fileId:file.id,name:file.name||file.id,
        kind:/\.(eml|msg)$/i.test(file.name||'')?'email':'file',
        policy:/\.(eml|msg)$/i.test(file.name||'')?'pinned':'latest',
        pinnedRevision:/\.(eml|msg)$/i.test(file.name||'')?file.revision:null,
      },
    }).run();
    setFilePickerOpen(false);
  };

  useEffect(() => {
    if (!editor || !editorReady) return;
    const target = editor.view.dom;
    const paste = (event: ClipboardEvent) => {
      if (event.clipboardData?.files.length) {
        const all = Array.from(event.clipboardData.files);
        event.preventDefault();
        const imageFiles = all.filter(f=>f.type.startsWith('image/'));
        const otherFiles = all.filter(f=>!f.type.startsWith('image/'));
        replaceImageRef.current=null;
        if (imageFiles.length) void images(imageFiles);
        if (otherFiles.length) void addNewFiles(otherFiles);
      } else if (event.clipboardData?.getData('text/html')) {
        event.preventDefault();
        const safe = safeStructuredPaste(event.clipboardData.getData('text/html'));
        editor.chain().focus().insertContent(safe).run();
      }
    };
    const drop = (event: DragEvent) => {
      // A browser may expose the dragged <img> as a file; never upload an internal move.
      if (imageDrags.has(editor.view)) return;
      const files = Array.from(event.dataTransfer?.files || []).filter(file=>file.type.startsWith('image/'));
      if (!files.length) return; // Other native ProseMirror drags.
      event.preventDefault();event.stopPropagation();
      const position = editor.view.posAtCoords({left:event.clientX,top:event.clientY});
      if(position) editor.commands.setTextSelection(position.pos);
      replaceImageRef.current=null;void images(files);
    };
    target.addEventListener('paste',paste,true);
    target.addEventListener('drop',drop,true);
    return ()=>{target.removeEventListener('paste',paste,true);target.removeEventListener('drop',drop,true);};
    // Editor is stable for this mounted Page; callback closures do not need rerender.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  },[editor,editorReady]);

  const actions: {label:string;run:()=>void}[] = [
    {label:'Bold',run:()=>editor?.chain().focus().toggleBold().run()},
    {label:'Italic',run:()=>editor?.chain().focus().toggleItalic().run()},
    {label:'Underline',run:()=>editor?.chain().focus().toggleUnderline().run()},
    {label:'Highlight',run:()=>editor?.chain().focus().toggleHighlight().run()},
    {label:'Bullet List',run:()=>editor?.chain().focus().toggleBulletList().run()},
    {label:'Checklist',run:()=>editor?.chain().focus().toggleTaskList().run()},
    {label:'Link',run:()=>{
      const url=window.prompt('Enter HTTP(S), mailto, or Work Page URL:','https://');
      if (url && (/^https?:\/\/[^\s<>]+$/i.test(url)||/^mailto:[^\s<>]+$/i.test(url)||
        /^#\/[-\w/%?.=&]+$/.test(url)||/^\/app\/n\/[-\w/%?.=&]+$/.test(url)))
        editor?.chain().focus().setLink({href:url}).run();
    }},
    {label:'Table',run:()=>editor?.chain().focus().insertTable({rows:3,cols:3,withHeaderRow:true}).run()},
    {label:'Undo',run:()=>editor?.chain().focus().undo().run()},
    {label:'Redo',run:()=>editor?.chain().focus().redo().run()},
  ];
  const pastePlain=async()=>{
    try{
      const plain=await navigator.clipboard.readText();
      if(!plain)return;
      editor?.chain().focus().insertContent(plain.split(/\r?\n/).map(text=>({
        type:'paragraph',...(text?{content:[{type:'text',text}]}:{}),
      }))).run();
    }catch{setError('Clipboard access was blocked. Use Ctrl+Shift+V or your browser Paste as Plain Text action.');}
  };
  const attachPageOptions=async()=>{
    setPagePickerOpen(true);setError('');
    try{
      setPageSearch('');
      if(eventMode){
        const result=await get<{items:{id:string;owner_id:string;section_id:string;section_title:string;title:string;sourcePath:{id:string;title:string}[]}[]}>('notebook-v36-reference-tree',{id:nodeId});
        setPageOptions(result.items.map(p=>({id:p.id,ownerId:p.owner_id,sectionId:p.section_id,title:p.title,path:[...p.sourcePath,{id:p.section_id,title:p.section_title}]})));
      }else{
        const result=await get<{items:typeof pageOptions}>('notebook-v35-page-options',{id:nodeId});
        setPageOptions(result.items);
      }
    }catch(e){setError(e instanceof Error?e.message:'Cannot load Page options');}
  };
  const linkPage=(page:{id:string;ownerId:string;sectionId:string;title:string})=>{
    if(!editor)return;
    const href='/app/n/'+encodeURIComponent(page.ownerId)+'/notes?section='+
      encodeURIComponent(page.sectionId)+'&page='+encodeURIComponent(page.id);
    if(!editor.state.selection.empty)editor.chain().focus().setLink({href}).run();
    else editor.chain().focus().insertContent('<a href="'+href+'">'+page.title.replace(/[<>&]/g,'')+'</a>').run();
    setPagePickerOpen(false);
  };
  const openResourcePicker=async()=>{
    setResourcePicker(true);setResourceSearch('');setError('');
    try{const data=await get<{items:typeof resourceOptions}>('materials-v40-note-options',{id:nodeId},{timeoutMs:15000});setResourceOptions(data.items);}
    catch(e){setError(e instanceof Error?e.message:'Resource list unavailable');}
  };
  const linkResource=async(item:typeof resourceOptions[number])=>{
    if(!editor)return;
    try{
      const pinned=resourcePinned||item.pinned;
      if(pinned)await post('materials-v40-pin',{id:item.ownerId,resource:item.id,revision:item.revision});
      const href='/app/n/'+encodeURIComponent(item.ownerId)+'/materials?view=workspace&resource='+encodeURIComponent(item.id)+(pinned?'&revision='+item.revision:'');
      if(!editor.state.selection.empty)editor.chain().focus().setLink({href}).run();
      else editor.chain().focus().insertContent({type:'text',text:item.title+(pinned?' · Rev '+item.revision:''),marks:[{type:'link',attrs:{href}}]}).run();
      setResourcePicker(false);
    }catch(e){setError(e instanceof Error?e.message:'Resource link unavailable');}
  };
  const previewAttachment=async(item:Attachment)=>{
    const request=++attachmentRequest.current;
    setOpenAttachment(item);setMailPreview(null);
    if(item.kind!=='email')return;
    try{
      const preview=await get<NonNullable<typeof mailPreview>>('notebook-v35-email-preview',{id:nodeId,page:pageId,fileId:item.fileId,refId:item.refId});
      if(request===attachmentRequest.current)setMailPreview(preview);
    }catch(e){
      if(request===attachmentRequest.current)setMailPreview({status:'unavailable',reason:e instanceof Error?e.message:'Unable to preview email'});
    }
  };
  const activateInline=(target:EventTarget|null)=>{
    if(!editor||!(target instanceof Element)||!editor.view.dom.contains(target))return false;
    const card=target.closest('[data-kbw-attachment]');
    if(card){
      const item=collectAttachments(editor.getJSON()).find(a=>a.refId===card.getAttribute('refid'));
      if(item)void previewAttachment(item);
      else setError('Attachment reference unavailable. Check Files for the preserved original.');
      return true;
    }
    return activateNoteLink(target);
  };
  /** Text before the cursor decides whether the /, @ or # menu is open. */
  function detectTrigger(instance:Editor){
    const sel=instance.state.selection;
    const parent=sel.$from.parent;
    let found:Trigger|null=null;
    if(sel.empty&&parent.isTextblock&&parent.type.name!=='codeBlock'){
      const before=parent.textBetween(0,sel.$from.parentOffset,undefined,'\ufffc');
      for(const {kind,pattern} of TRIGGERS){
        if(kind==='task'&&parent.type.name==='heading')continue;
        const match=pattern.exec(before);
        if(match){
          const query=match[1]??'';
          const from=sel.from-query.length-1;
          if(dismissedRef.current===from)break;
          let x=0,y=0;
          try{
            const at=instance.view.coordsAtPos(from);
            const box=canvasRef.current?.getBoundingClientRect();
            if(box){x=Math.max(4,Math.min(at.left-box.left,box.width-290));y=at.bottom-box.top+4;}
          }catch{/* position stays at the top-left */}
          found={kind,query,from,to:sel.from,x,y};
          break;
        }
      }
    }
    if(!found)dismissedRef.current=null;
    const previous=triggerRef.current;
    if(!found||!previous||previous.kind!==found.kind||previous.query!==found.query){
      menuRef.current={items:menuRef.current.items,index:0};setMenuIndex(0);
    }
    triggerRef.current=found;
    setTrigger(found);
  }
  function closeTrigger(){triggerRef.current=null;setTrigger(null);}
  /** Remove the typed "/query" (or "@query", "#query") before running a command. */
  const consumeTrigger=()=>{
    const open=triggerRef.current;
    if(open&&editor)editor.chain().focus().deleteRange({from:open.from,to:open.to}).run();
    closeTrigger();
  };
  const insertFromSlash=(run:()=>void)=>{consumeTrigger();run();};
  const insertMention=(text:string,href:string)=>{
    const open=triggerRef.current;
    if(!editor||!open)return;
    editor.chain().focus().deleteRange({from:open.from,to:open.to})
      .insertContent([{type:'text',text,marks:[{type:'link',attrs:{href}}]},{type:'text',text:' '}]).run();
    closeTrigger();
  };
  const startMention=(char:'@'|'#')=>{
    const open=triggerRef.current;
    if(!editor)return;
    const chain=editor.chain().focus();
    if(open)chain.deleteRange({from:open.from,to:open.to});
    // A leading space keeps "#" from turning the line into a heading.
    const at=editor.state.selection.$from;
    chain.insertContent((at.parentOffset>0&&!open?' ':'')+char).run();
  };
  const slashCommands:(MenuItem&{keywords:string})[]=[
    {key:'text',icon:'¶',label:'Text',keywords:'paragraph plain',run:()=>insertFromSlash(()=>editor?.chain().focus().setParagraph().run())},
    {key:'h1',icon:'H1',label:'Heading 1',hint:'#',keywords:'title h1',run:()=>insertFromSlash(()=>editor?.chain().focus().setHeading({level:1}).run())},
    {key:'h2',icon:'H2',label:'Heading 2',hint:'##',keywords:'subtitle h2',run:()=>insertFromSlash(()=>editor?.chain().focus().setHeading({level:2}).run())},
    {key:'h3',icon:'H3',label:'Heading 3',hint:'###',keywords:'h3',run:()=>insertFromSlash(()=>editor?.chain().focus().setHeading({level:3}).run())},
    {key:'bullet',icon:'•',label:'Bulleted list',hint:'-',keywords:'list ul',run:()=>insertFromSlash(()=>editor?.chain().focus().toggleBulletList().run())},
    {key:'numbered',icon:'1.',label:'Numbered list',hint:'1.',keywords:'list ol ordered',run:()=>insertFromSlash(()=>editor?.chain().focus().toggleOrderedList().run())},
    {key:'todo',icon:'☑',label:'To-do list',hint:'[ ]',keywords:'checklist task checkbox',run:()=>insertFromSlash(()=>editor?.chain().focus().toggleTaskList().run())},
    {key:'quote',icon:'❝',label:'Quote',hint:'>',keywords:'blockquote',run:()=>insertFromSlash(()=>editor?.chain().focus().toggleBlockquote().run())},
    {key:'callout',icon:'💡',label:'Callout',hint:'>!',keywords:'note tip warning info highlight box',run:()=>insertFromSlash(()=>{
      if(!editor?.chain().focus().wrapIn('callout',{tone:'info'}).run())editor?.chain().focus().insertContent(calloutJson()).run();})},
    {key:'toggle',icon:'▸',label:'Toggle',hint:'>>',keywords:'collapse details fold',run:()=>insertFromSlash(()=>{if(editor)insertToggle(editor);})},
    {key:'code',icon:'</>',label:'Code',hint:'```',keywords:'code block snippet',run:()=>insertFromSlash(()=>editor?.chain().focus().toggleCodeBlock().run())},
    {key:'divider',icon:'—',label:'Divider',hint:'---',keywords:'line hr separator',run:()=>insertFromSlash(()=>editor?.chain().focus().setHorizontalRule().run())},
    {key:'table',icon:'▤',label:'Table',keywords:'grid',run:()=>insertFromSlash(()=>editor?.chain().focus().insertTable({rows:3,cols:3,withHeaderRow:true}).run())},
    {key:'picture',icon:'▣',label:'Picture',keywords:'image photo',run:()=>insertFromSlash(()=>{replaceImageRef.current=null;imgInput.current?.click();})},
    {key:'file',icon:'📎',label:'File',keywords:'attachment upload',run:()=>insertFromSlash(openAttachmentChooser)},
    {key:'page',icon:'@',label:'Link to page',hint:'@',keywords:'mention page link',run:()=>startMention('@')},
    {key:'task',icon:'#',label:'Link to task',hint:'#',keywords:'mention task link',run:()=>startMention('#')},
    {key:'resource',icon:'↗',label:'Material resource',keywords:'material html resource',run:()=>insertFromSlash(()=>void openResourcePicker())},
  ];
  useEffect(()=>{
    if(trigger?.kind!=='page')return;
    let alive=true;
    const timer=window.setTimeout(()=>{
      get<{items:{id:string;title:string;ownerId:string;sourcePath?:string[]}[];scopeRootId?:string}>(
        'notebook-v35-page-options',{id:nodeId,q:trigger.query})
        .then(data=>{if(alive){setMentionPages(data.items.filter(item=>item.id!==pageId).slice(0,12));setMentionRoot(data.scopeRootId??null);}})
        .catch(()=>{if(alive)setMentionPages([]);});
    },120);
    return ()=>{alive=false;window.clearTimeout(timer);};
  },[trigger?.kind,trigger?.query,nodeId,pageId]);
  useEffect(()=>{
    if(trigger?.kind!=='task'||mentionTasks)return;
    get<{items:{id:string;title:string;status:string;path:{title:string}[]}[]}>('tasks',{scope:'node',id:projectId??nodeId,direct:0})
      .then(data=>setMentionTasks(data.items)).catch(()=>setMentionTasks([]));
  },[trigger?.kind,mentionTasks,projectId,nodeId]);
  const menuItems:MenuItem[]=!trigger?[]:trigger.kind==='slash'
    ?slashCommands.filter(c=>{const q=trigger.query.toLowerCase();return !q||c.label.toLowerCase().includes(q)||c.keywords.includes(q);})
    :trigger.kind==='page'
      ?mentionPages.map(p=>({key:p.id,icon:'📄',label:p.title,hint:(p.sourcePath??[]).slice(-1)[0],
          run:()=>insertMention(p.title,pageHref(mentionRoot??projectId??p.ownerId,p.id))}))
      :(mentionTasks??[]).filter(t=>!trigger.query||t.title.toLowerCase().includes(trigger.query.toLowerCase())).slice(0,12)
          .map(t=>({key:t.id,icon:t.status==='Done'?'☑':'☐',label:t.title,hint:t.path.slice(-1)[0]?.title,
            run:()=>insertMention(t.title,taskHref(t.id))}));
  menuRef.current={items:menuItems,index:Math.min(menuRef.current.index,Math.max(0,menuItems.length-1))};
  const tableCommands: { label:string; short:string; run:()=>boolean; dangerous?:boolean }[] = [
    {label:'Insert row above',short:'↑ Row',run:()=>editor?.chain().focus().addRowBefore().run() || false},
    {label:'Insert row below',short:'↓ Row',run:()=>editor?.chain().focus().addRowAfter().run() || false},
    {label:'Insert column left',short:'← Col',run:()=>editor?.chain().focus().addColumnBefore().run() || false},
    {label:'Insert column right',short:'→ Col',run:()=>editor?.chain().focus().addColumnAfter().run() || false},
    {label:'Delete row',short:'− Row',run:()=>editor?.chain().focus().deleteRow().run() || false,dangerous:true},
    {label:'Delete column',short:'− Col',run:()=>editor?.chain().focus().deleteColumn().run() || false,dangerous:true},
    {label:'Merge cells',short:'Merge',run:()=>editor?.chain().focus().mergeCells().run() || false},
    {label:'Split cell',short:'Split',run:()=>editor?.chain().focus().splitCell().run() || false},
    {label:'Toggle header row',short:'Hdr Row',run:()=>editor?.chain().focus().toggleHeaderRow().run() || false},
    {label:'Toggle header column',short:'Hdr Col',run:()=>editor?.chain().focus().toggleHeaderColumn().run() || false},
    {label:'Delete table',short:'× Table',run:()=>editor?.chain().focus().deleteTable().run() || false,dangerous:true},
  ];
  const runTableCommand = (item:typeof tableCommands[number]) => {
    if (item.run()) setTableMenu(null);
  };
  useEffect(()=>{
    if(!tableMenu)return;
    const outside=(event:PointerEvent)=>{
      if(event.target instanceof Element && !event.target.closest('.kbw-v35-table-context'))
        setTableMenu(null);
    };
    document.addEventListener('pointerdown',outside);
    return ()=>document.removeEventListener('pointerdown',outside);
  },[tableMenu]);
  const borderControls = (contextMenu=false) => <div className="kbw-v35-border-editor"
    role="group" aria-label="Edit table borders">
    <select aria-label="Border target" value={borderScope} onChange={event=>setBorderScope(event.target.value as BorderScope)}>
      <option value="selection">Selected cell(s)</option><option value="row">Row(s)</option>
      <option value="column">Column(s)</option><option value="table">Whole table</option>
    </select>
    <select aria-label="Border placement" value={borderPlacement}
      onChange={event=>setBorderPlacement(event.target.value as BorderPlacement)}>
      <option value="all">All borders</option><option value="outer">Outside borders</option>
      <option value="inner">Inside borders</option><option value="top">Top border</option>
      <option value="right">Right border</option><option value="bottom">Bottom border</option>
      <option value="left">Left border</option>
    </select>
    <select aria-label="Border line style" value={borderStyle}
      onChange={event=>setBorderStyle(event.target.value as BorderStyle)}>
      {BORDER_STYLES.map(style=><option key={style} value={style}>{style}</option>)}
    </select>
    <select aria-label="Border thickness" value={borderWidth}
      onChange={event=>setBorderWidth(Number(event.target.value) as BorderWidth)}>
      {BORDER_WIDTHS.map(width=><option key={width} value={width}>{width}px</option>)}
    </select>
    <select aria-label="Border color" value={borderColor}
      onChange={event=>setBorderColor(event.target.value as BorderColor)}>
      {BORDER_COLORS.map(color=><option key={color} value={color}>{color}</option>)}
    </select>
    <button type="button" aria-label="Apply table borders"
      onMouseDown={event=>event.preventDefault()} onClick={()=>{
        if(editor) setTableBorders(editor,borderScope,borderPlacement,
          makeBorderToken(borderStyle,borderWidth,borderColor));
        if(contextMenu)setTableMenu(null);
      }}>Apply</button>
    <button type="button" aria-label="Remove table borders"
      onMouseDown={event=>event.preventDefault()} onClick={()=>{
        if(editor)setTableBorders(editor,borderScope,borderPlacement,'none');
        if(contextMenu)setTableMenu(null);
      }}>No border</button>
  </div>;
  const tableControls = (contextMenu=false) => <div className={contextMenu?'kbw-v35-table-context-actions':'kbw-v35-table-actions'}>
    {tableCommands.map(item=><button key={item.label} type="button" title={item.label}
      aria-label={item.label} data-danger={item.dangerous?'true':undefined}
      onMouseDown={event=>event.preventDefault()}
      onClick={()=>runTableCommand(item)}>{contextMenu?item.label:item.short}</button>)}
    <button type="button" className="kbw-v35-border-toggle" aria-label="Table border settings"
      aria-expanded={borderOpen} onMouseDown={event=>event.preventDefault()}
      onClick={()=>setBorderOpen(v=>!v)}>▦ Borders</button>
    {borderOpen?borderControls(contextMenu):null}
    <div className="kbw-v35-table-colors" role="group" aria-label="Table background colors">
      <select value={tableScope} aria-label="Background color scope" onChange={event=>
        setTableScope(event.target.value as TableColorScope)}>
        <option value="cell">Cell background</option><option value="row">Row background</option>
        <option value="column">Column background</option>
      </select>
      {TABLE_BACKGROUNDS.map(color=><button key={color} type="button"
        aria-label={'Set '+tableScope+' background '+color}
        title={(color==='none'?'Clear':color)+' '+tableScope+' background'}
        className="kbw-v35-swatch" data-color={color}
        onMouseDown={event=>event.preventDefault()}
        onClick={()=>{if(editor)colorTableSelection(editor,tableScope,color);if(contextMenu)setTableMenu(null);}}>
        {color==='none'?'×':''}</button>)}
    </div>
  </div>;
  const rowAtPointer = (target:EventTarget|null, clientX:number, clientY:number) => {
    if (!(target instanceof Element) || target.closest('.column-resize-handle')) return null;
    const cell=target.closest('td,th');
    if (!(cell instanceof HTMLTableCellElement) || !editor?.view.dom.contains(cell)) return null;
    if (cell.rowSpan > 1) return null; // A spanned cell's bottom is not a single row boundary.
    const row=cell.closest('tr');
    if (!(row instanceof HTMLTableRowElement)) return null;
    const rect=cell.getBoundingClientRect();
    const rowRect=row.getBoundingClientRect();
    // Keep the column handle's bottom-right corner reserved for native column resizing.
    if (Math.abs(clientY-rowRect.bottom)>8 || Math.abs(clientX-rect.right)<=12) return null;
    return row;
  };
  const handleRowBorderHover = (event:ReactPointerEvent<HTMLDivElement>) => {
    if(rowDragRef.current) return;
    const row=rowAtPointer(event.target,event.clientX,event.clientY);
    if(rowHoverRef.current!==row){
      rowHoverRef.current?.classList.remove('kbw-v35-row-edge');
      rowHoverRef.current=row;
      row?.classList.add('kbw-v35-row-edge');
    }
  };
  const handleRowResizeStart = (event:ReactPointerEvent<HTMLDivElement>) => {
    if(!editor || event.button!==0 || rowDragRef.current) return;
    const row=rowAtPointer(event.target,event.clientX,event.clientY);
    if(!row)return;
    let rowPos=-1;
    try {
      const pos=editor.view.posAtDOM(row,0);
      const resolved=editor.state.doc.resolve(pos);
      for(let depth=resolved.depth;depth>0;depth--){
        if(resolved.node(depth).type.name==='tableRow'){rowPos=resolved.before(depth);break;}
      }
    }catch{return;}
    if(rowPos<0 || editor.state.doc.nodeAt(rowPos)?.type.name!=='tableRow')return;
    event.preventDefault();
    setTableMenu(null);
    const pointerId=event.pointerId;
    const startY=event.clientY;
    const startHeight=Math.round(row.getBoundingClientRect().height);
    const previousHeight=row.style.height;
    let latest=startHeight;
    let ended=false;
    document.documentElement.classList.add('kbw-v35-row-dragging');
    row.classList.add('kbw-v35-row-being-resized');
    const move=(e:PointerEvent)=>{
      if(e.pointerId!==pointerId)return;
      latest=Math.max(MIN_ROW_HEIGHT,Math.min(MAX_ROW_HEIGHT,
        Math.round(startHeight+(e.clientY-startY))));
      row.style.height=latest+'px';
      e.preventDefault();
    };
    const cleanup=()=>{
      if(ended)return false;
      ended=true;
      document.removeEventListener('pointermove',move);
      document.removeEventListener('pointerup',up);
      document.removeEventListener('pointercancel',cancel);
      document.removeEventListener('keydown',key);
      window.removeEventListener('blur',cancel);
      document.documentElement.classList.remove('kbw-v35-row-dragging');
      row.classList.remove('kbw-v35-row-being-resized','kbw-v35-row-edge');
      row.style.height=previousHeight;
      rowHoverRef.current=null;
      rowDragRef.current=null;
      return true;
    };
    const commit=()=>{
      if(!cleanup())return;
      if(Math.abs(latest-startHeight)>=2) setTableRowHeight(editor,rowPos,latest);
    };
    const up=(e:PointerEvent)=>{if(e.pointerId===pointerId)commit();};
    const cancel=()=>{cleanup();};
    const key=(e:KeyboardEvent)=>{if(e.key==='Escape'){e.preventDefault();cancel();}};
    document.addEventListener('pointermove',move,{passive:false});
    document.addEventListener('pointerup',up);
    document.addEventListener('pointercancel',cancel);
    document.addEventListener('keydown',key);
    window.addEventListener('blur',cancel);
    rowDragRef.current={cancel};
  };
  const toolbar = <div className="kbw-v35-toolbar" role="toolbar" aria-label="Page rich text tools">
    <select aria-label="Outline level" defaultValue="paragraph" onChange={e=>{
      const value=e.currentTarget.value;
      if (value==='paragraph') editor?.chain().focus().setParagraph().run();
      else editor?.chain().focus().setHeading({level:Number(value) as 1|2|3|4|5}).run();
    }}>
      <option value="paragraph">Text</option>{[1,2,3,4,5].map(n=><option key={n} value={n}>H{n}</option>)}
    </select>
    {actions.slice(0,4).map(item=><button key={item.label} type="button"
      title={item.label} aria-label={item.label}
      onMouseDown={event=>event.preventDefault()} onClick={item.run}>
      {({Bold:'B',Italic:'I',Underline:'U',Highlight:'◐'} as Record<string,string>)[item.label]}</button>)}
    <select aria-label="Text color" defaultValue="" onChange={e=>{
      if(e.target.value==='default')editor?.chain().focus().unsetMark('noteColor').run();
      else editor?.chain().focus().setMark('noteColor',{token:e.target.value}).run();
      e.target.value='';
    }}><option value="" disabled>Color</option><option value="default">Default</option>
      <option value="note-color-blue">Blue</option><option value="note-color-green">Green</option>
      <option value="note-color-red">Red</option><option value="note-color-amber">Amber</option>
      <option value="note-color-purple">Purple</option></select>
    <button type="button" aria-label="Callout" title="Callout (>! )" onMouseDown={e=>e.preventDefault()}
      onClick={()=>{if(!editor?.chain().focus().wrapIn('callout',{tone:'info'}).run())editor?.chain().focus().insertContent(calloutJson()).run();}}>💡</button>
    <button type="button" aria-label="Toggle block" title="Toggle (>> )" onMouseDown={e=>e.preventDefault()}
      onClick={()=>{if(editor)insertToggle(editor);}}>▸</button>
    <button type="button" aria-label="Link to page" title="Link to page (@)" onMouseDown={e=>e.preventDefault()}
      onClick={()=>startMention('@')}>@</button>
    <button type="button" aria-label="Link to task" title="Link to task (#)" onMouseDown={e=>e.preventDefault()}
      onClick={()=>startMention('#')}>#</button>
    <button type="button" aria-label="Outline panel" aria-expanded={outlineOpen}
      onClick={()=>setOutlineOpen(v=>!v)}>☷ Outline</button>
    <button type="button" aria-label="Attachments" aria-expanded={attachmentOpen}
      onClick={()=>setAttachmentOpen(v=>!v)}>▤ Files ({attachments.length})</button>
    <button type="button" aria-label="Insert" aria-expanded={menuOpen} onClick={()=>setMenuOpen(v=>!v)}>+ Insert</button>
    {menuOpen?<div className="kbw-v35-insert-menu" role="group" aria-label="Insert options">
      {actions.slice(4).map(item=><button key={item.label} type="button" onMouseDown={e=>e.preventDefault()}
        onClick={()=>{item.run();setMenuOpen(false);}}>{item.label}</button>)}
      <button type="button" onClick={()=>{replaceImageRef.current=null;imgInput.current?.click();}}>Insert Picture</button>
      <button type="button" onMouseDown={e=>e.preventDefault()} onClick={openAttachmentChooser}>Upload Attachment</button>
      <button type="button" onClick={()=>void attachExisting()}>Attach Existing</button>
      <button type="button" onClick={()=>void attachPageOptions()}>Link Another Page</button>
      <button type="button" onClick={()=>void openResourcePicker()}>Link Material Resource</button>
      <button type="button" onClick={()=>void pastePlain()}>Paste as Plain Text</button>
      <button type="button" onClick={()=>editor?.chain().focus().setHorizontalRule().run()}>Divider</button>
    </div>:null}
    <input type="file" ref={imgInput} hidden multiple accept="image/png,image/jpeg,image/webp,image/gif"
      onChange={e=>{void images(Array.from(e.target.files||[]));e.target.value='';}}/>
    <input type="file" ref={fileInput} hidden multiple
      onChange={e=>{void addNewFiles(Array.from(e.target.files||[]));e.target.value='';}}/>
  </div>;

  return <section className="kbw-v35-editor" data-page-id={pageId}>
    {toolbarTarget?createPortal(toolbar,toolbarTarget):toolbar}
    {busy?<p role="status" className="kbw-v35-upload-status">{uploadStatus || 'Uploading attachment…'}</p>:null}
    {error?<p role="alert" className="kbw-v35-upload-error">{error}</p>:null}
    {!busy&&!error&&uploadStatus?<p role="status" className="kbw-v35-upload-status">{uploadStatus}</p>:null}
    {outlineOpen?<aside className="kbw-v35-outline" aria-label="Page outline">
      <strong>Outline · {outline.length} headings</strong>
      {outline.length===0?<span>Use H1–H5 to create a collapsible outline.</span>:null}
      {outline.map(entry=><div key={entry.id} className="kbw-v35-outline-item"
        style={{paddingInlineStart:(entry.level-1)*15}} draggable
        data-dragged={draggedOutline===entry.id?'true':undefined}
        title="Drag to move this heading and its children before a sibling; use ⇤/⇥ for levels"
        onDragStart={event=>{setDraggedOutline(entry.id);event.dataTransfer?.setData('text/plain',entry.id);}}
        onDragOver={event=>{if(draggedOutline)event.preventDefault();}}
        onDragEnd={()=>setDraggedOutline(null)}
        onDrop={event=>{event.preventDefault();if(editor&&draggedOutline)dragOutlineBefore(editor,draggedOutline,entry.id);
          setDraggedOutline(null);}}>
        <button type="button" aria-label={'Toggle '+entry.title}
          aria-expanded={!collapsed.includes(entry.id)} onClick={()=>
            setCollapsed(curr=>curr.includes(entry.id)?
              curr.filter(id=>id!==entry.id):[...curr,entry.id])}>
          {collapsed.includes(entry.id)?'▸':'▾'}
        </button>
        <button type="button" onClick={()=>{
          setCollapsed(curr=>curr.filter(id=>id!==entry.id));
          const target=editor?.view.dom.querySelector('[data-block-id="'+entry.id+'"]');
          target?.scrollIntoView({block:'center',behavior:'smooth'});
        }}>{entry.title}</button>
        <span className="kbw-v35-outline-actions">
          {(['up','down','outdent','indent'] as const).map(action=><button
            key={action} type="button" title={action+' entire heading subtree'}
            aria-label={action+' heading subtree: '+entry.title}
            onMouseDown={e=>e.preventDefault()}
            onClick={()=>{if(editor)editOutlineSubtree(editor,entry.id,action);}}>
            {({up:'↑',down:'↓',outdent:'⇤',indent:'⇥'} as const)[action]}</button>)}
        </span>
        <button type="button" aria-label={'Copy deep link to '+entry.title} onClick={()=>{
          const url=window.location.origin+window.location.pathname+
            window.location.search.replace(/([?&])block=[^&]*&?/,'$1').replace(/[?&]$/,'')+
            (window.location.search.includes('?')?'&':'?')+'block='+encodeURIComponent(entry.id);
          void navigator.clipboard?.writeText(url).catch(()=>window.prompt('Copy link',url));
        }}>↗</button>
      </div>)}
    </aside>:null}
    {pagePickerOpen?<div className="kbw-v35-file-picker" role="dialog" aria-label="Link a Page">
      <strong>Link Page · Same Project</strong>
      <button type="button" onClick={()=>setPagePickerOpen(false)} aria-label="Close Page picker">✕</button>
      {eventMode?<><input type="search" aria-label="Search Page tree" placeholder="Search titles and paths…" value={pageSearch} onChange={e=>setPageSearch(e.target.value)}/>
        {(()=>{type Opt=typeof pageOptions[number];const items=pageOptions.filter(p=>[...(p.path??[]).map(x=>x.title),p.title].join(' / ').toLowerCase().includes(pageSearch.toLowerCase()));
          const render=(rows:Opt[],depth:number):React.ReactNode=>{
            const groups=new Map<string,{title:string;rows:Opt[]}>();
            const leaves=rows.filter(p=>!(p.path??[])[depth]);
            for(const p of rows){const branch=p.path?.[depth];if(!branch)continue;if(!groups.has(branch.id))groups.set(branch.id,{title:branch.title,rows:[]});groups.get(branch.id)!.rows.push(p);}
            return <div className="kbw-journal-tree-branch">{Array.from(groups.entries()).map(([id,g])=><details key={id} open={pageSearch||depth===0?true:undefined}><summary>{g.title}</summary>{render(g.rows,depth+1)}</details>)}{leaves.map(p=><button type="button" key={p.id} onClick={()=>linkPage(p)}>{p.title}</button>)}</div>;
          };return render(items,0);})()}</>:pageOptions.map(page=><button type="button" key={page.id} onClick={()=>linkPage(page)}>{page.title}</button>)}
      {!pageOptions.length?<span>No other Pages found.</span>:null}
    </div>:null}
    {resourcePicker?<div className="kbw-v35-file-picker" role="dialog" aria-label="Link Material Resource">
      <strong>Living Resources · Same Project</strong>
      <button type="button" onClick={()=>setResourcePicker(false)} aria-label="Close Resource picker">✕</button>
      <input type="search" aria-label="Search Material Resources" placeholder="Search registered HTML…" value={resourceSearch} onChange={e=>setResourceSearch(e.target.value)}/>
      <label><input type="checkbox" checked={resourcePinned} onChange={e=>setResourcePinned(e.target.checked)}/> Pin exact revision</label>
      {resourceOptions.filter(r=>r.title.toLowerCase().includes(resourceSearch.toLowerCase())).map(r=><button type="button" key={r.id} onClick={()=>void linkResource(r)}>{r.title} · Rev {r.revision}</button>)}
      {!resourceOptions.length?<span>No registered resources in this project.</span>:null}
    </div>:null}
    {filePickerOpen?<div className="kbw-v35-file-picker" role="dialog" aria-label="Attach existing File Hub item">
      <strong>Files associated with this Work level + recoverable pending uploads</strong>
      <button type="button" onClick={()=>setFilePickerOpen(false)} aria-label="Close file picker">✕</button>
      {files.map(file=><button type="button" key={file.id}
        onClick={()=>linkExisting(file)}>{file.name||file.id}</button>)}
      {files.length===0?<span>No linked files available. Upload a new attachment instead.</span>:null}
    </div>:null}
    {tableActive?<div className="kbw-v35-table-tools" role="toolbar" aria-label="Table editing tools">
      <span className="kbw-v35-table-tools-label">Table</span>{tableControls()}
    </div>:null}
    {calloutTone?<div className="kbw-v35-table-tools kbw-callout-tools" role="toolbar" aria-label="Callout style">
      <span className="kbw-v35-table-tools-label">Callout</span>
      {CALLOUT_TONES.map(tone=><button key={tone} type="button" data-tone={tone} aria-pressed={calloutTone===tone}
        onMouseDown={e=>e.preventDefault()} onClick={()=>{editor?.chain().focus().updateAttributes('callout',{tone}).run();setCalloutTone(tone);}}>
        {CALLOUT_LABEL[tone]}</button>)}
      <button type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>{editor?.chain().focus().lift('callout').run();setCalloutTone(null);}}>Remove callout</button>
    </div>:null}
    {selectedImage?<div className="kbw-v35-image-controls" role="group" aria-label="Selected image actions">
      <button type="button" onClick={()=>{
        const width=window.prompt('Image width in pixels (40–2400)',String(editor?.getAttributes('image').width || 480));
        if(width&&/^\d+$/.test(width)&&Number(width)>=40&&Number(width)<=2400)
          editor?.chain().focus().updateAttributes('image',{width:Number(width),height:null}).run();
      }}>Resize</button>
      <span className="kbw-image-layout-label">Own row</span>
      {(['left','center','right'] as const).map(align=><button key={align} type="button" title={'Independent block · '+align}
        onMouseDown={e=>e.preventDefault()} onClick={()=>editor?.chain().focus().updateAttributes('image',{align,wrap:null}).run()}>{align}</button>)}
      <span className="kbw-image-layout-label">Wrap text</span>
      {(['left','right'] as const).map(side=><button key={side} type="button" aria-pressed={selectedImageWrap===side}
        title={'Float image '+side+' and let text flow around it'} onMouseDown={e=>e.preventDefault()}
        onClick={()=>editor?.chain().focus().updateAttributes('image',{align:side,wrap:side}).run()}>Wrap {side}</button>)}
      <button type="button" title="Enable text wrapping and place the cursor beside this image"
        onMouseDown={e=>e.preventDefault()} onClick={()=>editor&&writeBesideImage(editor)}>Write beside</button>
      <button type="button" onMouseDown={e=>e.preventDefault()} onClick={()=>editor?.chain().focus().updateAttributes('image',{width:null,height:null}).run()}>Reset size</button>
      <span className="kbw-image-layout-label">Drag to move</span>
      <button type="button" title="Move image up" onMouseDown={e=>e.preventDefault()} onClick={()=>editor&&moveSelectedImage(editor,-1)}>↑</button>
      <button type="button" title="Move image down" onMouseDown={e=>e.preventDefault()} onClick={()=>editor&&moveSelectedImage(editor,1)}>↓</button>
      <button type="button" onClick={()=>{replaceImageRef.current=editor?.getAttributes('image').refId||null;imgInput.current?.click();}}>Replace</button>
      <button type="button" onClick={()=>{
        const caption=window.prompt('Image description / caption','');
        if(caption!==null)editor?.chain().focus().updateAttributes('image',{caption}).run();
      }}>Caption</button>
    </div>:null}
    <div className="kbw-v35-canvas-wrap" ref={canvasRef}
      onClickCapture={event=>{if(!event.altKey&&activateInline(event.target)){event.preventDefault();event.stopPropagation();}}}
      onKeyDownCapture={event=>{if((event.key==='Enter'||event.key===' ')&&event.target instanceof Element&&event.target.closest('[data-kbw-attachment],a[href]')&&activateInline(event.target)){event.preventDefault();event.stopPropagation();}}}
      onPointerMove={handleRowBorderHover}
      onPointerLeave={()=>{rowHoverRef.current?.classList.remove('kbw-v35-row-edge');rowHoverRef.current=null;}}
      onPointerDownCapture={handleRowResizeStart}
      onContextMenu={event=>{
      const cell=(event.target as HTMLElement).closest('td,th');
      if(!cell||!editor||!editor.view.dom.contains(cell))return;
      event.preventDefault();
      // Right-click targets that cell, even when the previous cursor was elsewhere.
      try{editor.commands.setTextSelection(editor.view.posAtDOM(cell,0));}catch{/* preserve selection */}
      setTableActive(true);
      const area=event.currentTarget.getBoundingClientRect();
      setTableMenu({x:Math.max(4,Math.min(event.clientX-area.left,area.width-260)),
        y:Math.max(4,event.clientY-area.top)});
    }} onKeyDown={event=>{if(event.key==='Escape')setTableMenu(null);}}>
      {outline.length>=2?<nav className="kbw-toc" aria-label="On this page">
        <strong>On this page</strong>
        {outline.map(entry=><button key={entry.id} type="button" style={{paddingInlineStart:6+(Math.min(entry.level,4)-1)*10}}
          onMouseDown={e=>e.preventDefault()} onClick={()=>{
            setCollapsed(curr=>curr.filter(id=>id!==entry.id));
            editor?.view.dom.querySelector('[data-block-id="'+entry.id+'"]')?.scrollIntoView({block:'start',behavior:'smooth'});
          }}>{entry.title}</button>)}
      </nav>:null}
      <EditorContent editor={editor} />
      {trigger&&(trigger.kind==='slash'||menuItems.length||trigger.kind==='task'&&!mentionTasks)?<div className="kbw-inline-menu" role="listbox"
        aria-label={trigger.kind==='slash'?'Insert block':trigger.kind==='page'?'Link a page':'Link a task'}
        style={{left:trigger.x,top:trigger.y}} onMouseDown={e=>e.preventDefault()}>
        <div className="kbw-inline-menu-head">{trigger.kind==='slash'?'Blocks':trigger.kind==='page'?'Link to page':'Link to task'}
          {trigger.query?<span> · “{trigger.query}”</span>:null}</div>
        {menuItems.map((item,index)=><button key={item.key} type="button" role="option" aria-selected={index===menuIndex}
          className={index===menuIndex?'is-active':''} onMouseEnter={()=>{menuRef.current={items:menuItems,index};setMenuIndex(index);}}
          onClick={item.run}><span className="kbw-inline-menu-icon" aria-hidden="true">{item.icon}</span>
          <span className="kbw-inline-menu-label">{item.label}</span>{item.hint?<small>{item.hint}</small>:null}</button>)}
        {!menuItems.length?<p className="kbw-inline-menu-empty">{trigger.kind==='task'&&!mentionTasks?'Loading tasks…':
          trigger.kind==='slash'?'No matching block':'Nothing found'}</p>:null}
      </div>:null}
      {tableMenu?<div className="kbw-v35-table-context" role="menu" aria-label="Table context menu"
        style={{left:tableMenu.x,top:tableMenu.y}}>
        <div className="kbw-v35-table-context-head"><strong>Table</strong>
          <button type="button" aria-label="Close table menu" onClick={()=>setTableMenu(null)}>×</button>
        </div>
        {tableControls(true)}
      </div>:null}
      {bubble?<div className="kbw-v35-bubble" role="toolbar" aria-label="Selected text formatting"
        style={{left:bubble.x,top:bubble.y}}>
        {actions.filter(action=>['Bold','Italic','Highlight','Bullet List','Link'].includes(action.label)).map(action=>
          <button key={action.label} type="button" aria-label={action.label} title={action.label}
            onMouseDown={event=>event.preventDefault()} onClick={action.run}>
            {({Bold:'B',Italic:'I',Highlight:'◐','Bullet List':'• ≡',Link:'↗'})[action.label]}
          </button>)}
      </div>:null}
    </div>
    {attachmentOpen?<div className="kbw-v35-attachments" aria-label="Page attachments">
      <strong>Page attachments ({attachments.length})</strong>
      {attachments.map(item=><div className="kbw-v35-attachment-row" key={item.refId}>
        <span>{item.kind==='email'?'✉':'▣'} {item.name}</span>
        <span className="muted">{item.policy==='pinned'?'Pinned Rev '+item.pinnedRevision:'Latest'}</span>
        <button type="button" onClick={()=>void previewAttachment(item)}>Open</button>
        <a href={fileUrl(item.fileId,item.policy==='pinned'?item.pinnedRevision:undefined)} target="_blank"
          rel="noopener noreferrer">Download</a>
      </div>)}
    </div>:null}
    {openAttachment?<ModalDialog portal label={'Open attachment: '+openAttachment.name} className="kbw-note-attachment-dialog" onClose={closeAttachment}>
      <div className="kbw-note-attachment-head"><strong>{openAttachment.name}</strong><button type="button" className="btn" data-autofocus onClick={closeAttachment} aria-label="Close attachment">×</button></div>
      <p className="muted">{openAttachment.policy==='pinned'?'Pinned Revision '+openAttachment.pinnedRevision:'Latest version'}</p>
      <div className="kbw-note-attachment-actions">
        <OpenNativeFile fileId={openAttachment.fileId} name={openAttachment.name} expectedRevision={openAttachment.policy==='pinned'?openAttachment.pinnedRevision:undefined}/>
        <a className="btn" href={fileUrl(openAttachment.fileId,openAttachment.policy==='pinned'?openAttachment.pinnedRevision:undefined)} download={openAttachment.name}>Download original</a>
      </div>
      {openAttachment.kind==='email'?<div className="kbw-note-email-preview" role="region" aria-label="Safe email preview">
        {!mailPreview?<p role="status">Loading email preview…</p>:mailPreview.status==='preview'?<>
          <strong>{mailPreview.subject||'Untitled email'}</strong>
          <small>From: {mailPreview.from||'Unknown'} · {mailPreview.date||'No date'}</small>
          <pre>{mailPreview.body||'(No plain-text body)'}</pre>
        </>:<p>{/\.msg$/i.test(openAttachment.name)?'Outlook MSG: use Windows Open to read the original in Outlook, or download this exact revision.':mailPreview.reason||'No safe preview available. Download the original file.'}</p>}
      </div>:null}
    </ModalDialog>:null}
  </section>;
}
