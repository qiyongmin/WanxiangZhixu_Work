/* Runs ONLY inside a disposable, network/filesystem-isolated browser namespace. */
'use strict';
const fs=require('node:fs');
const {spawn}=require('node:child_process');
const os=require('node:os');
const input=JSON.parse(fs.readFileSync(0,'utf8'));
if(Object.keys(os.networkInterfaces()).some(name=>name!=='lo')||fs.existsSync('/home'))throw Error('Isolation failed');
const browser=spawn(process.env.KBW_PREVIEW_BROWSER,[
  '--headless','--no-sandbox','--disable-dev-shm-usage','--disable-gpu',
  '--disable-extensions','--disable-background-networking','--disable-sync',
  '--disable-component-update','--disable-default-apps','--no-first-run',
  '--no-default-browser-check','--remote-debugging-pipe','--user-data-dir=/tmp/chromium',
  '--js-flags=--max-old-space-size=128','about:blank'
],{stdio:['ignore','ignore','ignore','pipe','pipe']});
let sequence=0,buffer='',closed=false;
const pending=new Map();
browser.on('exit',()=>{closed=true;for(const p of pending.values())p.reject(Error('Browser exited'));pending.clear();});
browser.stdio[4].on('data',chunk=>{
  buffer+=chunk.toString('utf8');
  if(buffer.length>12000000){browser.kill('SIGKILL');return;}
  let index;
  while((index=buffer.indexOf('\0'))>=0){
    const raw=buffer.slice(0,index);buffer=buffer.slice(index+1);
    let response;try{response=JSON.parse(raw);}catch{continue;}
    const task=pending.get(response.id);
    if(task){pending.delete(response.id);response.error?task.reject(Error('Browser command failed')):task.resolve(response.result);}
  }
});
function send(method,params={},sessionId){
  if(closed)return Promise.reject(Error('Browser closed'));
  return new Promise((resolve,reject)=>{
    const id=++sequence;pending.set(id,{resolve,reject});
    browser.stdio[3].write(JSON.stringify({id,method,params,...(sessionId?{sessionId}:{})})+'\0');
  });
}
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
(async()=>{
  try{
    const {targetId}=await send('Target.createTarget',{url:'about:blank'});
    const {sessionId}=await send('Target.attachToTarget',{targetId,flatten:true});
    const call=(method,params)=>send(method,params,sessionId);
    await call('Page.enable',{});
    await call('Emulation.setDeviceMetricsOverride',{width:input.width,height:input.height,deviceScaleFactor:1,mobile:false});
    const tree=await call('Page.getFrameTree',{});
    await call('Page.setDocumentContent',{frameId:tree.frameTree.frame.id,html:input.html});
    await sleep(250);
    for(const action of input.events){
      if(action.type==='click'){
        await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:action.x,y:action.y});
        await call('Input.dispatchMouseEvent',{type:'mousePressed',x:action.x,y:action.y,button:'left',clickCount:1});
        await call('Input.dispatchMouseEvent',{type:'mouseReleased',x:action.x,y:action.y,button:'left',clickCount:1});
      }else if(action.type==='scroll'){
        await call('Input.dispatchMouseEvent',{type:'mouseWheel',x:Math.floor(input.width/2),y:Math.floor(input.height/2),deltaX:0,deltaY:action.delta});
      }else if(action.type==='text'){
        await call('Input.insertText',{text:action.text});
      }else if(action.type==='key'){
        await call('Input.dispatchKeyEvent',{type:'keyDown',key:action.key,code:action.key});
        await call('Input.dispatchKeyEvent',{type:'keyUp',key:action.key,code:action.key});
      }
      await sleep(70);
    }
    await sleep(200);
    const shot=await call('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false});
    process.stdout.write(JSON.stringify({png:shot.data,width:input.width,height:input.height,isolated:true}));
  }catch{process.stderr.write('Isolated Chromium preview failed');process.exitCode=1;}
  finally{browser.kill('SIGKILL');setTimeout(()=>process.exit(process.exitCode||0),50).unref();}
})().catch(()=>{browser.kill('SIGKILL');process.exitCode=1;});
