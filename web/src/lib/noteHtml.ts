// Note 编辑器的 HTML 规范化与图片上传（Req 19）。
import { ApiError, postBinary } from './api';
import { L3 } from './labels';
import { sanitizeHtml } from './sanitize';
import { navigate, stripBase } from './router';
import type { NoteImageResult } from './types';

export const MAX_NOTES = 50;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;

/** `note_` + 16 位小写十六进制，符合服务端 `note_[a-z0-9]{8,48}`。 */
export function newNoteId(): string {
  const bytes = new Uint8Array(8);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes);
  else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  return 'note_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export type CleanResult = { ok: true; html: string } | { ok: false };

/**
 * 把 contenteditable 的 innerHTML 规范成服务端白名单可接受的形式：
 * `<strike>` → `<s>`，去掉没有 href 的 `<a>`（保留文字），再经 DOMPurify 净化。
 */
export function cleanNoteHtml(raw: string): CleanResult {
  const template = document.createElement('template');
  template.innerHTML = raw;
  for (const old of Array.from(template.content.querySelectorAll('strike'))) {
    const replacement = document.createElement('s');
    replacement.append(...Array.from(old.childNodes));
    old.replaceWith(replacement);
  }
  const first = sanitizeHtml(template.innerHTML);
  if (!first.ok) return { ok: false };
  const second = document.createElement('template');
  second.innerHTML = first.html;
  for (const anchor of Array.from(second.content.querySelectorAll('a:not([href])'))) {
    anchor.replaceWith(...Array.from(anchor.childNodes));
  }
  return { ok: true, html: second.innerHTML };
}

export interface ImageProblem {
  message: string;
}

/** 上传前的本地校验：格式与 8 MB 上限。 */
export function checkImage(file: Pick<File, 'type' | 'size'>): ImageProblem | null {
  if (!(IMAGE_TYPES as readonly string[]).includes(file.type)) return { message: L3.imageBadType };
  if (file.size > MAX_IMAGE_BYTES) return { message: L3.imageTooLarge };
  return null;
}

/** 把上传失败转成提示；404 `Unknown API endpoint` 提示重启后端服务。 */
export function imageErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.status === 404 && (error.code === 'unknown_endpoint' || /unknown/i.test(error.message))) {
      return L3.imageEndpointMissing;
    }
    if (error.status === 413) return L3.imageTooLarge;
    return error.message;
  }
  return error instanceof Error && error.message ? error.message : L3.imageFailed;
}

export function uploadNoteImage(nodeId: string, file: File): Promise<NoteImageResult> {
  return postBinary<NoteImageResult>(`/api/work-hub/note-image?taskId=${encodeURIComponent(nodeId)}`, file, file.type);
}

/** Convert only recognized Outlook mailbox UI routes to a message-read deep link.
 * The persisted href remains untouched; existing deep links and other sites pass through.
 * This is a best-effort OWA compatibility route, not a Graph-generated webLink. */
export function noteLinkDestination(href: string): string {
  try {
    const url = new URL(href);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
        !['outlook.cloud.microsoft','outlook.office.com','outlook.office365.com'].includes(url.hostname)) return href;
    const match = /^\/mail\/(?:inbox|sentitems|drafts|deleteditems|archive|junkemail)\/id\/([^/]+)\/?$/i.exec(url.pathname);
    if (!match) return href;
    const id = decodeURIComponent(match[1]!);
    if (!/^[A-Za-z0-9+/_=-]{10,2048}$/.test(id)) return href;
    const encoded = encodeURIComponent(id);
    return url.origin+'/mail/deeplink/read/'+encoded+'?ItemID='+encoded+'&exvsurl=1&viewmodel=ReadMessageItem';
  } catch { return href; }
}

/** Explicit activation for links inside contenteditable, where native clicks
 * otherwise only move the caret. Preserve the same safe URI boundary as Notes. */
export function activateNoteLink(target: EventTarget|null): boolean {
  const anchor=target instanceof Element?target.closest('a[href]'):null;
  if(!anchor)return false;
  const href=anchor.getAttribute('href')||'';
  if (/^\/app\/n\/[-\w/%?.=&]+$/.test(href)){navigate(stripBase(href));return true;}
  if (/^#\/[-\w/%?.=&]+$/.test(href)){navigate(href.slice(1));return true;}
  if (/^(https?:\/\/|mailto:)[^\s<>\u0000-\u001f]+$/i.test(href)){
    try{
      const url=new URL(href);
      if(url.protocol==='mailto:'||(['http:','https:'].includes(url.protocol)&&url.hostname)){
        window.open(noteLinkDestination(href),'_blank','noopener,noreferrer');
      }
    }catch{/* Do not navigate invalid URLs. */}
  }
  return true;
}

export const FILE_URL = /^\/api\/file-hub\/file\?id=file_[0-9a-f]{32}&mode=inline$/;
