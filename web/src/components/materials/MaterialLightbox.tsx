import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fileUrl, previewKind } from '../../lib/preview';
import { MaterialFormatIcon } from './MaterialFormatIcon';
import { OpenNativeFile } from '../preview/OpenNativeFile';
import { PreviewContent } from '../preview/PreviewDrawer';
import type { materialGroups } from './MaterialsTab';
import './material-gallery.css';

type Item = ReturnType<typeof materialGroups>[number]['entries'][number];

export function FileTile({item}:{item:Item}) {
  const kind = previewKind(item.fileName,item.size);
  const [failed,setFailed]=useState(false);
  const [excerpt,setExcerpt]=useState('');
  const id=item.fileId;
  const version=item.target?.kind==='file' && item.target.revision!=null ? '&revision='+item.target.revision : '';
  const tile=useRef<HTMLSpanElement>(null);
  const [visible,setVisible]=useState(false);
  useEffect(()=>{
    if (!tile.current || typeof IntersectionObserver==='undefined') {setVisible(true);return;}
    const observer=new IntersectionObserver(([entry])=>{if(entry?.isIntersecting){setVisible(true);observer.disconnect();}});
    observer.observe(tile.current);return ()=>observer.disconnect();
  },[]);
  useEffect(()=>{
    if(!visible || !id || item.missing || !['text','markdown'].includes(kind))return;
    const controller=new AbortController();
    fetch(fileUrl(id,'preview-text')+version,{signal:controller.signal}).then(r=>r.json()).then(result=>setExcerpt(result.data?.text?.slice(0,1200)||'')).catch(()=>{});
    return ()=>controller.abort();
  },[id,kind,visible,item.missing,version]);
  const office=kind==='extracted' && !version;
  const pageUrl=id && (kind==='pdf' || kind==='html' || office) ? (office ? '/api/file-hub/office/pdf?id='+encodeURIComponent(id) : fileUrl(id,kind==='html'?'safe-html':'inline')+version) : '';
  return <span ref={tile} className="material-cover" aria-hidden="true">
    {visible && id && !failed && !item.missing && kind==='image' ? <img draggable={false} src={fileUrl(id,'inline')+version} alt="" onError={()=>setFailed(true)}/> :
    visible && !item.missing && pageUrl ? <iframe title={item.title+' cover'} inert tabIndex={-1} sandbox={kind==='html'?'':undefined} src={pageUrl+'#page=1&toolbar=0&navpanes=0&view=Fit'} /> :
    excerpt ? <span className="cover-excerpt">{excerpt}</span> :
    <span className="gallery-format"><MaterialFormatIcon name={item.fileName} materialType={item.material?.materialType} format={item.material?.format}/><small>{item.missing?'Original missing':item.fileName.split('.').pop()?.slice(0,12).toUpperCase()}</small></span>}
  </span>;
}
export function MaterialLightbox({items,initial,origin,onClose,onPreview,onDelete,deleteDisabled}:{items:Item[];initial:string;origin:HTMLElement;onClose:()=>void;onPreview:(item:Item)=>void;onDelete?:(item:Item)=>void;deleteDisabled?:boolean}) {
  const [key,setKey]=useState(initial);
  const [full,setFull]=useState(false);
  const index=Math.max(0,items.findIndex(i=>i.key===key));
  const item=items[index];
  const dialog=useRef<HTMLDialogElement>(null);
  useLayoutEffect(()=>{const d=dialog.current;if(!d)return;d.showModal();return ()=>{d.close();if(origin.isConnected)origin.focus({preventScroll:true});};},[origin]);
  function step(delta:number){setKey(items[(index+delta+items.length)%items.length]!.key);}
  return <dialog className={'material-reader'+(full?' reader-full':'')} ref={dialog} aria-label="Material preview"
    onCancel={e=>{e.preventDefault();onClose();}} onClick={e=>{if(e.target===dialog.current)onClose();}}>
    {item && <section className="reader-window"><header><strong>{item.title}</strong><button className="btn" onClick={()=>setFull(!full)}>{full?'Exit full screen':'Full screen'}</button>
      <button className="btn" aria-label="Close preview" onClick={onClose}>×</button></header>
      <div className="reader-body">{item.target ? <PreviewContent key={item.key} target={item.target} inlineControls={false} verifySource/> : <p>No preview is available for this material.</p>}</div>
      <footer>{items.length>1 && <><button className="btn" aria-label="Previous file" onClick={()=>step(-1)}>‹</button><span>File {index+1} / {items.length}</span><button className="btn" aria-label="Next file" onClick={()=>step(1)}>›</button></>}
      <button className="btn" onClick={()=>{onClose();onPreview(item);}}>Split view</button>
      {item.fileId&&!item.missing&&<OpenNativeFile fileId={item.fileId} name={item.title}/>}{item.fileId?.startsWith('file_')&&onDelete&&<button className="btn btn-danger" disabled={deleteDisabled} onClick={()=>onDelete(item)}>{item.missing?'Clean up missing file and all links…':'Delete original / clean up stale links…'}</button>}</footer></section>}
  </dialog>;
}
