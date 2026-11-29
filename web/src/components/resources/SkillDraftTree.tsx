import { useRef, useState } from 'react';
import { FileTree, SmartFileEditor, type SkillFiles, type Content } from './SkillFileWorkspace';
import { Icon } from '../icons';
import { studioRequest } from './SkillStudioMetadata';

type Tree={files:SkillFiles;directories:string[]};
const parent=(p:string)=>p.split('/').slice(0,-1).join('/');
const basename=(p:string)=>p.split('/').pop()||'';
function parents(p:string){const parts=p.split('/');return parts.slice(0,-1).map((_,i)=>parts.slice(0,i+1).join('/'));}
function valid(p:string){return !!p&&p.length<=240&&p.split('/').length<=16&&!p.startsWith('/')&&p.split('/').every(part=>part&&part!=='.'&&part!=='..'&&!/[<>:"|?*\\\x00-\x1f]/.test(part)&&!/[. ]$/.test(part)&&!/^\.git/i.test(part)&&!['.env','node_modules','__pycache__'].includes(part)&&!/^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part));}
function allDirs(tree:Tree){return [...new Set([...tree.directories,...Object.keys(tree.files).flatMap(parents),...tree.directories.flatMap(parents)])].sort();}
async function fileContent(file:File):Promise<Content>{
  if(file.size>4*1024*1024)throw new Error('File exceeds 4 MiB limit');
  const bytes=new Uint8Array(await file.arrayBuffer());
  try{return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}
  catch{let binary='';for(let i=0;i<bytes.length;i+=8192)binary+=String.fromCharCode(...bytes.subarray(i,i+8192));return {base64:btoa(binary)};}
}
export function SkillDraftTree({tree,onChange,protectEntry=true,skillId}:{tree:Tree;onChange:(tree:Tree)=>void;protectEntry?:boolean;skillId?:string}){
  const [recovery,setRecovery]=useState<{id:string;paths:string[];directories:string[];created:string}[]|null>(null);
  const [recovering,setRecovering]=useState(false);
  const liveTree=useRef(tree);liveTree.current=tree;
  const [active,setActive]=useState('SKILL.md' in tree.files?'SKILL.md':Object.keys(tree.files)[0]||'');
  const [folder,setFolder]=useState('');
  const [selected,setSelected]=useState(active);
  const [operation,setOperation]=useState<'file'|'folder'|'rename'|'copy'|null>(null);
  const [path,setPath]=useState('');
  const [error,setError]=useState('');
  const [undo,setUndo]=useState<Tree|null>(null);
  const [uploading,setUploading]=useState(false);
  const input=useRef<HTMLInputElement>(null);
  const directories=allDirs(tree);
  const file=active in tree.files?active:Object.keys(tree.files)[0]||'';
  const commit=(next:Tree)=>{setUndo(tree);onChange(next);setError('');};
  const guarded=(p:string)=>protectEntry&&p==='SKILL.md';
  const occupied=(p:string,ignore='')=>[...Object.keys(tree.files),...directories].some(other=>other!==ignore&&other.toLowerCase()===p.toLowerCase());
  const check=(p:string,ignore='')=>{
    if(!valid(p)||p.endsWith('/SKILL.md'))throw new Error('Invalid or protected Skill path');
    if(occupied(p,ignore))throw new Error('A file or folder already uses that path');
    if(parents(p).some(a=>a in tree.files&&a!==ignore))throw new Error('A parent path is a file');
  };
  const transform=(from:string,to:string,copy=false)=>{
    if(!from||guarded(from)||from===to||to.startsWith(from+'/'))throw new Error('Cannot move the protected entry or move a directory into itself');
    check(to,copy?'':from);
    const files={...tree.files},dirs=new Set(directories);
    const isIn=(p:string)=>p===from||p.startsWith(from+'/');
    for(const [p,value] of Object.entries(tree.files))if(isIn(p)){
      const dest=to+p.slice(from.length);check(dest,copy?'':p);
      files[dest]=value;if(!copy)delete files[p];
    }
    for(const p of directories)if(isIn(p)){dirs.add(to+p.slice(from.length));if(!copy)dirs.delete(p);}
    parents(to).forEach(p=>dirs.add(p));
    commit({files,directories:[...dirs]});setSelected(to);setFolder(to in files?parent(to):to);if(file===from||file.startsWith(from+'/'))setActive(to+file.slice(from.length));
  };
  const choose=(kind:typeof operation)=>{
    setOperation(kind);setError('');
    setPath(kind==='file'||kind==='folder'?(folder?folder+'/':''):kind==='copy'?selected+'-copy':selected);
  };
  const execute=()=>{
    try{
      const p=path.trim();
      if(operation==='rename'||operation==='copy')transform(selected,p,operation==='copy');
      else{
        check(p);
        if(operation==='file'){commit({files:{...tree.files,[p]:''},directories:[...new Set([...directories,...parents(p)])]});setActive(p);setSelected(p);setFolder(parent(p));}
        else {commit({files:tree.files,directories:[...new Set([...directories,...parents(p),p])]});setFolder(p);setSelected(p);}
      }
      setOperation(null);
    }catch(e){setError(String(e));}
  };
  const remove=()=>{
    if(!selected||guarded(selected))return;
    if(!window.confirm('Remove '+selected+' from this draft? You can undo before applying a version.'))return;
    const matches=(p:string)=>p===selected||p.startsWith(selected+'/');
    const files=Object.fromEntries(Object.entries(tree.files).filter(([p])=>!matches(p)));
    commit({files,directories:directories.filter(p=>!matches(p))});setSelected('');setFolder('');
  };
  const upload=async(files:FileList|null)=>{
    if(!files)return;setUploading(true);
    try{
      const next={...tree.files};
      for(const blob of Array.from(files)){
        const p=(folder?folder+'/':'')+(blob.webkitRelativePath||blob.name);
        check(p);if(p in next)throw new Error('Duplicate upload path');
        next[p]=await fileContent(blob);
      }
      commit({files:next,directories:[...new Set([...directories,...Object.keys(next).flatMap(parents)])]});
    }catch(e){setError(String(e));}finally{setUploading(false);if(input.current)input.current.value='';}
  };
  const loadRecovery=async()=>{
    if(!skillId)return;
    try{setRecovery(await studioRequest('view=skill-file-recovery&id='+encodeURIComponent(skillId)));setError('');}
    catch(e){setError(String(e));}
  };
  const recoverEntry=async(id:string)=>{
    if(!skillId||recovering)return;
    setRecovering(true);
    try{
      const data=await studioRequest<Tree>('view=skill-file-recovery-entry&id='+encodeURIComponent(skillId)+'&entryId='+encodeURIComponent(id));
      const current=liveTree.current,dirs=allDirs(current),used=new Map([...Object.keys(current.files),...dirs].map(p=>[p.toLowerCase(),p]));
      const files={...current.files};const nextDirs=new Set(dirs);
      for(const path of [...data.directories,...Object.keys(data.files)]){
        if(!valid(path)||path==='SKILL.md'||path.endsWith('/SKILL.md'))throw new Error('Protected or invalid recovery path');
        if(parents(path).some(p=>Object.keys(files).some(f=>f.toLowerCase()===p.toLowerCase())))throw new Error('A parent path is a file: '+path);
        const existing=used.get(path.toLowerCase());
        if(existing&&((path in data.files)||existing!==path||existing in files))throw new Error('Recovery would overwrite an existing path: '+path);
      }
      for(const path of data.directories)nextDirs.add(path);
      for(const [path,value] of Object.entries(data.files)){files[path]=value;parents(path).forEach(p=>nextDirs.add(p));}
      onChange({files,directories:[...nextDirs]});setError('');
    }catch(e){setError(String(e));}finally{setRecovering(false);}
  };
  const download=()=>{
    const value=tree.files[selected];if(value===undefined)return;
    const blob=typeof value==='string'?new Blob([value]):new Blob([Uint8Array.from(atob(value.base64),c=>c.charCodeAt(0))]);
    const uri=URL.createObjectURL(blob),a=document.createElement('a');a.href=uri;a.download=basename(selected);a.click();window.setTimeout(()=>URL.revokeObjectURL(uri),1000);
  };
  return <div>
    <div className="resources-actions skill-md-toolbar">
      <button className="btn" type="button" onClick={()=>choose('file')}><Icon name="file-text"/> New file</button>
      <button className="btn" type="button" onClick={()=>choose('folder')}><Icon name="folder"/> New folder</button>
      <button className="btn" type="button" disabled={uploading} onClick={()=>input.current?.click()}>Upload</button>
      <input ref={input} type="file" multiple hidden onChange={e=>void upload(e.target.files)}/>
      <button className="btn" type="button" disabled={!selected||guarded(selected)} onClick={()=>choose('rename')}>Rename / Move</button>
      <button className="btn" type="button" disabled={!selected||guarded(selected)} onClick={()=>choose('copy')}>Copy</button>
      <button className="btn" type="button" disabled={!selected||guarded(selected)} onClick={remove}>Delete</button>
      <button className="btn" type="button" disabled={!(selected in tree.files)} onClick={download}><Icon name="download"/> File</button>
      <button className="btn" type="button" disabled={!undo} onClick={()=>{if(undo&&window.confirm('Restore the tree before the last structural operation? Any edits made since then will be replaced.')){onChange(undo);setUndo(null);setSelected('');setFolder('');}}}>Undo tree change</button>
      {skillId&&<button className="btn" type="button" onClick={()=>recovery?setRecovery(null):void loadRecovery()}>File recovery</button>}
    </div>
    {recovery&&<section className="resources-panel"><div className="resources-editor-head"><strong>Removed file history</strong><button className="btn" type="button" onClick={()=>void loadRecovery()}>Refresh</button></div><p className="muted">Saved removals survive reloads. Restore copies into the draft without replacing an existing path.</p>{!recovery.length&&<p>No saved removals.</p>}{recovery.map(entry=><div className="skill-studio-link-row" key={entry.id}><div><small>{new Date(entry.created).toLocaleString()}</small><p>{[...entry.paths,...entry.directories.map(p=>p+'/')].join(', ')}</p></div><button className="btn" type="button" disabled={recovering} onClick={()=>void recoverEntry(entry.id)}>Restore files</button></div>)}</section>}
    <p className="muted">Selected: {selected||'Skill root'} · New files: {folder||'Skill root'}</p>
    {error&&<p className="error-bar" role="alert">{error}</p>}
    {operation&&<form className="resources-add-file" onSubmit={e=>{e.preventDefault();execute();}}>
      <input aria-label="Relative path" value={path} onChange={e=>setPath(e.target.value)} placeholder="references/examples/guide.md"/>
      <button className="btn" type="button" onClick={()=>setOperation(null)}>Cancel</button><button className="btn btn-primary" type="submit">Confirm</button>
    </form>}
    <div className="skill-file-workspace">
      <FileTree paths={Object.keys(tree.files)} directories={directories} active={selected||file} onSelect={p=>{setActive(p);setSelected(p);setFolder(parent(p));}} onFolder={p=>{setFolder(p);setSelected(p);}} onMove={(from,to)=>{try{transform(from,(to?to+'/':'')+basename(from));}catch(e){setError(String(e));}}}/>
      <SmartFileEditor key={file} path={file} files={tree.files} value={tree.files[file]} onChange={value=>onChange({...tree,files:{...tree.files,[file]:value}})}/>
    </div>
  </div>;
}
