import { useMemo, useRef, useState } from 'react';
import MarkdownIt from 'markdown-it';
import DOMPurify from 'dompurify';
import { Icon } from '../icons';
import { IsolatedHtmlPreview } from './IsolatedHtmlPreview';

export type Content = string | { base64:string };
export type SkillFiles = Record<string,Content>;
type Node = {path:string;name:string;children:Node[];folder:boolean};
function makeTree(paths:string[],directories:string[]=[]):Node[] {
  const root:Node[]=[];
  for(const path of [...directories,...paths]){
    const parts=path.split('/');
    let children=root;
    parts.forEach((name,index)=>{
      const key=parts.slice(0,index+1).join('/');
      let found=children.find(n=>n.path===key);
      if(!found){found={path:key,name,children:[],folder:index<parts.length-1||directories.includes(path)};children.push(found);}
      children=found.children;
    });
  }
  const sort=(list:Node[])=>{list.sort((a,b)=>a.path==='SKILL.md'?-1:b.path==='SKILL.md'?1:Number(b.folder)-Number(a.folder)||a.name.localeCompare(b.name));list.forEach(n=>sort(n.children));};
  sort(root);return root;
}
export function FileTree({paths,active,onSelect,directories=[],onFolder,onMove}:{paths:string[];active:string;onSelect:(path:string)=>void;directories?:string[];onFolder?:(path:string)=>void;onMove?:(from:string,toFolder:string)=>void}){
  const tree=useMemo(()=>makeTree(paths,directories),[paths.join('\n'),directories.join('\n')]);
  const [closed,setClosed]=useState<Record<string,boolean>>({});
  const render=(nodes:Node[],depth:number):React.ReactNode=>nodes.map(node=><div key={node.path}>
    <button type="button" className={'skill-tree-row'+(node.path===active?' is-active':'')} style={{paddingInlineStart:8+depth*14}}
      aria-expanded={node.folder?!closed[node.path]:undefined} aria-current={node.path===active?'true':undefined}
      title={node.path} draggable={!!onMove&&node.path!=='SKILL.md'}
      onDragStart={e=>{e.dataTransfer.setData('application/x-kbw-skill-path',node.path);e.dataTransfer.effectAllowed='move';}}
      onDragOver={e=>{if(node.folder&&onMove)e.preventDefault();}}
      onDrop={e=>{if(node.folder&&onMove){e.preventDefault();e.stopPropagation();const from=e.dataTransfer.getData('application/x-kbw-skill-path');if(from)onMove(from,node.path);}}}
      onClick={()=>{if(node.folder){onFolder?.(node.path);setClosed(old=>({...old,[node.path]:!old[node.path]}));}else onSelect(node.path);}}> 
      <Icon name={node.folder?(closed[node.path]?'chevron-right':'chevron-down'):'file-text'}/>
      {node.folder&&<Icon name="folder"/>}<span>{node.name}</span>
    </button>
    {node.folder&&!closed[node.path]&&render(node.children,depth+1)}
  </div>);
  return <nav className="skill-file-tree" aria-label="Skill files"><strong>Explorer</strong>
    {onFolder&&<button className="skill-tree-row" type="button" onClick={()=>onFolder('')} onDragOver={e=>{if(onMove)e.preventDefault();}} onDrop={e=>{if(onMove){e.preventDefault();const path=e.dataTransfer.getData('application/x-kbw-skill-path');if(path)onMove(path,'');}}}><Icon name="folder"/> <span>Skill root</span></button>}
    {render(tree,0)}</nav>;
}
const markdown=new MarkdownIt({html:false,linkify:false});
function safeMarkup(raw:string,html=false,entry='',files:SkillFiles={}){
  const asset=(value:string,origin=entry)=>{
    try{
      const url=new URL(value,'https://skill.invalid/'+origin);
      if(url.origin!=='https://skill.invalid'||url.search||url.hash)return null;
      const path=decodeURIComponent(url.pathname.slice(1)),item=files[path];
      return item===undefined?null:{path,item};
    }catch{return null;}
  };
  const raster=(value:string,origin=entry)=>{
    const hit=asset(value,origin);if(!hit||typeof hit.item==='string'||! /\.(png|jpe?g|gif|webp)$/i.test(hit.path))return '';
    const ext=hit.path.split('.').pop()!.toLowerCase();return 'data:image/'+(ext==='jpg'?'jpeg':ext)+';base64,'+hit.item.base64;
  };
  const css=(value:string,origin=entry)=>value.replace(/@import\s+[^;]+;/gi,'').replace(/url\(\s*(['"]?)([^)'"]+)\1\s*\)/gi,(_all,_q,url)=>'url("'+(raster(url,origin)||'data:,')+'")');
  const cleaned=DOMPurify.sanitize(raw,{
    FORBID_TAGS:['script','iframe','object','embed','form','input','button','textarea','select','meta','base','link','svg','math','video','audio','source'],
    FORBID_ATTR:['srcdoc','srcset','ping','action','formaction','target','poster'],
    ADD_TAGS:html?['style']:[],
    RETURN_DOM_FRAGMENT:true,
  });
  const container=document.createElement('div');
  cleaned.querySelectorAll('[src],[href],[style]').forEach(node=>{
    if(node.hasAttribute('src')){
      const url=raster(node.getAttribute('src')||'');if(url&&node.tagName==='IMG')node.setAttribute('src',url);else node.removeAttribute('src');
    }
    if(node.hasAttribute('href')&&!node.getAttribute('href')?.startsWith('#'))node.removeAttribute('href');
    if(node.hasAttribute('style'))node.setAttribute('style',css(node.getAttribute('style')||''));
  });
  cleaned.querySelectorAll('style').forEach(node=>{node.textContent=css(node.textContent||'').replace(/<\/style/gi,'<\\/style');});
  container.append(cleaned);
  // Resolve only exact package-local stylesheet links. No remote resource loads.
  if(html)for(const match of raw.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>/gi)){
    const hit=asset(match[1]||'');if(hit&&hit.path.endsWith('.css')&&typeof hit.item==='string'){
      const style=document.createElement('style');style.textContent=css(hit.item,hit.path).replace(/<\/style/gi,'<\\/style');container.prepend(style);
    }
  }
  return container.innerHTML;
}
function previewDocument(source:string,html:boolean,path:string,files:SkillFiles){
  return '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; img-src data:; font-src data:; form-action \'none\'; base-uri \'none\'; object-src \'none\'"><style>body{font:15px/1.65 system-ui,sans-serif;margin:20px;overflow-wrap:anywhere;color:#20242a;background:#fff}pre{white-space:pre-wrap;background:#f2f4f6;padding:12px}table{border-collapse:collapse}th,td{border:1px solid #ccd3db;padding:6px}img{max-width:100%}</style></head><body>'+safeMarkup(html?source:markdown.render(source),html,path,files)+'</body></html>';
}
export function SmartFileEditor({path,value,onChange,readOnly=false,files={}}:{path:string;value:Content|undefined;onChange?:(value:string)=>void;readOnly?:boolean;files?:SkillFiles}){
  const [mode,setMode]=useState<'edit'|'split'|'preview'>(readOnly?'preview':'edit');
  const [interactive,setInteractive]=useState(false);
  const area=useRef<HTMLTextAreaElement>(null);
  const md=/\.md$/i.test(path),html=/\.html?$/i.test(path),json=/\.json$/i.test(path);
  const text=typeof value==='string'?value:null;
  const jsonError=useMemo(()=>{if(!json||text===null)return '';try{JSON.parse(text);return '';}catch(e){return String(e);}},[json,text]);
  const preview=useMemo(()=>text!==null&&(md||html)?previewDocument(text,html,path,files):'', [text,md,html,path,files]);
  const editMode=!readOnly&&(mode==='edit'||mode==='split'||!(md||html));
  const showPreview=readOnly||mode==='preview'||mode==='split';
  const insert=(left:string,right='')=>{
    if(!area.current||text===null||!onChange)return;
    const start=area.current.selectionStart,end=area.current.selectionEnd;
    onChange(text.slice(0,start)+left+text.slice(start,end)+right+text.slice(end));
    requestAnimationFrame(()=>{area.current?.focus();area.current?.setSelectionRange(start+left.length,end+left.length);});
  };
  if(text===null)return <div className="skill-file-content"><p className="muted">Binary file · original bytes preserved</p>{value&&typeof value==='object'&&/\.(png|jpe?g|gif|webp)$/i.test(path)&&<img alt={path} style={{maxWidth:'100%'}} src={'data:image/'+(/\.jpe?g$/i.test(path)?'jpeg':path.split('.').pop()!.toLowerCase())+';base64,'+value.base64}/>}</div>;
  return <div className="skill-file-content">
    <div className="resources-editor-head"><strong>{path}</strong>{(md||html)&&!readOnly&&<div className="resources-actions">{(['edit','split','preview'] as const).map(m=><button type="button" className={'btn'+(m===mode?' btn-primary':'')} key={m} onClick={()=>setMode(m)} aria-pressed={mode===m}>{m}</button>)}</div>}</div>
    {md&&editMode&&<div className="resources-actions skill-md-toolbar">{[['Heading','# ',''],['Bold','**','**'],['Italic','*','*'],['List','- ',''],['Code','`','`'],['Link','[','](https://)']].map(([label,left,right])=><button type="button" key={label} className="btn" onClick={()=>insert(left||'',right||'')}>{label}</button>)}</div>}
    {json&&<div className="resources-actions"><small role={jsonError?'status':undefined} className={jsonError?'error-bar':'muted'}>{jsonError||'Valid JSON'}</small>{editMode&&<button type="button" className="btn" disabled={!!jsonError} onClick={()=>onChange?.(JSON.stringify(JSON.parse(text),null,2)+'\n')}>Format JSON</button>}</div>}
    <div className={'skill-editor-panes'+(editMode&&showPreview&&(md||html)?' split':'')}>
      {editMode&&<textarea ref={area} className="resources-code" spellCheck={false} aria-label={'Edit '+path} rows={20} value={text} onChange={e=>onChange?.(e.target.value)} onKeyDown={e=>{if(e.key==='Tab'&&!md){e.preventDefault();insert('  ');}}}/>}
      {showPreview&&(md||html)&&<iframe className="skill-file-preview" title={path+' Safe Preview'} sandbox="" referrerPolicy="no-referrer" srcDoc={preview}/>}
      {readOnly&&!md&&!html&&<pre className="resources-code">{text}</pre>}
    </div>
    {(md||html)&&showPreview&&<small className="muted">Safe Preview · scripts, external navigation and network disabled</small>}
    {html&&'SKILL.md' in files&&<div className="resources-actions"><button className="btn" onClick={()=>setInteractive(!interactive)}>{interactive?'Close interactive preview':'Interactive Preview'}</button></div>}
    {html&&interactive&&<IsolatedHtmlPreview entry={path} files={files} onClose={()=>setInteractive(false)}/>}
  </div>;
}
