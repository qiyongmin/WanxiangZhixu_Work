'use strict';
const assert=require('node:assert/strict');
const {chromium}=require(process.env.KB_WORK_PLAYWRIGHT_PATH||'playwright');
const base=process.env.KB_WORK_BASE_URL||'http://127.0.0.1:8001';
const readonly=process.env.KB_WORK_V40_READONLY==='1';
const api=async(ctx,view,params={})=>{
  const r=await ctx.request.get(base+'/api/work-hub?'+new URLSearchParams({view,...params}));
  assert.ok(r.ok(),view+' '+r.status());return (await r.json()).data;
};
const wait=async(fn,label)=>{
  for(let i=0;i<80;i++){if(await fn())return;await new Promise(r=>setTimeout(r,150));}
  throw Error('Timed out: '+label);
};
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const probe=await browser.newContext();
  assert.equal((await api(probe,'materials-v40-status')).ready,true);
  const tree=await api(probe,'tree');
  let target=null,items=[];
  for(const n of tree.nodes){
    if(!readonly&&n.id!=='demo-orion')continue;
    const r=await api(probe,'materials-v40-list',{id:n.id});
    if(r.items.length){target=n;items=r.items;break;}
  }
  assert.ok(target,'Need linked HTML in fixture or production');
  const route=base+'/app/n/'+encodeURIComponent(target.id)+'/materials';
  await probe.close();
  for(const width of [1440,820,390,320]){
    const ctx=await browser.newContext({viewport:{width,height:900}});
    const page=await ctx.newPage(),errors=[],writes=[];
    page.on('pageerror',e=>errors.push(e.message));page.on('request',r=>{if(r.method()!=='GET')writes.push(r.method());});
    await page.goto(route);
    await page.locator('.materials-library-compact').waitFor();
    assert.equal(await page.locator('.materials-v40-nav').count(),0,'No redundant view tabs in Library');
    const gallery=page.locator('.material-gallery').first();
    await gallery.waitFor();
    const sizes=[];
    for(const name of ['Large gallery','Medium gallery','Small gallery']){
      await page.getByRole('button',{name,exact:true}).click();
      sizes.push(await gallery.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length));
    }
    assert.ok(sizes[0]<=sizes[1]&&sizes[1]<=sizes[2],'Smaller gallery must show at least as many columns');
    await page.reload();
    await page.locator('.materials-library-compact[data-gallery-size=small]').waitFor();
    await page.locator('summary[aria-label="Manage"]').click();
    await page.getByRole('button',{name:'HTML Resource Studio',exact:true}).click();
    await page.getByRole('complementary',{name:'Resource Explorer'}).waitFor();
    await page.locator('.materials-v40-candidate,.materials-v40-resource').first().waitFor();
    await page.getByRole('searchbox',{name:'Search Resources'}).fill('nonexistent-synthetic-filter');
    await page.getByText('No matching HTML materials.',{exact:false}).waitFor();
    await page.getByRole('searchbox',{name:'Search Resources'}).fill('');
    await page.getByRole('button',{name:'← Library',exact:true}).click();
    await page.locator('.materials-library-compact').waitFor();
    const size=await page.evaluate(()=>({w:document.documentElement.clientWidth,s:document.documentElement.scrollWidth}));
    assert.ok(size.s<=size.w+8,'Page overflow '+width+': '+JSON.stringify(size));
    assert.deepEqual(errors,[]);assert.deepEqual(writes,[]);
    console.log('PASS '+width+'px Library / Workspace candidate discovery (read only)');
    await ctx.close();
  }
  if(readonly)return;
  assert.equal(target.id,'demo-orion');
  const ctx=await browser.newContext({viewport:{width:1440,height:900},permissions:['clipboard-read','clipboard-write']});
  const page=await ctx.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept(d.type()==='prompt'?'QA HTML Resource':undefined).catch(()=>{}));
  await page.goto(route+'?view=workspace');
  await page.getByRole('button',{name:'Register resource',exact:true}).first().click();
  await page.getByRole('button',{name:'Source',exact:true}).waitFor();
  const rid=new URL(page.url()).searchParams.get('resource');
  assert.ok(rid);
  await page.getByRole('button',{name:'Source',exact:true}).click();
  const editor=page.getByRole('textbox',{name:'HTML source',exact:true});
  await editor.fill('<h1>Browser QA Published</h1><p>Knowledge content</p><link rel="stylesheet" href="style.css"><script src="app.js"></script><script>fetch("data.json").then(r=>r.json()).then(d=>document.body.dataset.value=d.value).catch(()=>document.body.dataset.value="unavailable")</script>');
  await page.getByText('Draft saved locally. Original unchanged.',{exact:true}).waitFor({timeout:18000});
  let detail=await api(ctx,'materials-v40-detail',{id:target.id,resource:rid});
  assert.match(detail.source,/Original/);assert.match(detail.draft.source,/Browser QA Published/);
  await page.locator('.materials-v40-canvas details.material-tools>summary').click();
  await page.getByRole('button',{name:'Copy pinned link',exact:true}).click();
  await page.getByText('Pinned link copied. Exact revision retained.',{exact:true}).waitFor();
  const oldLink=await page.evaluate(()=>navigator.clipboard.readText());assert.match(oldLink,/revision=1$/);
  await page.getByRole('button',{name:'Publish revision',exact:true}).click();
  await wait(async()=>{detail=await api(ctx,'materials-v40-detail',{id:target.id,resource:rid});return detail.fileRevision===2;},'publish');
  await page.getByText('Published Revision 2',{exact:true}).waitFor();
  await page.getByRole('button',{name:'AI View',exact:true}).click();
  await page.getByText(/Knowledge content/).waitFor();
  const resourceMenu=page.locator('.materials-v40-canvas details.material-tools');
  if(await resourceMenu.getAttribute('open')===null)await resourceMenu.locator('summary').click();
  await page.getByRole('button',{name:'Quick Access +',exact:true}).click();
  await page.getByText('Added to L1 Quick Access.',{exact:true}).waitFor();
  const n=await api(ctx,'node',{id:target.id});assert.ok(n.resourceLinks.some(s=>s.target.includes(rid)));
  await page.goto(base+oldLink);
  await page.getByRole('button',{name:'Source',exact:true}).click();
  assert.match(await editor.inputValue(),/Original/);assert.equal(await editor.getAttribute('readonly'),'');
  await page.getByRole('button',{name:'Back to Latest',exact:true}).click();
  await page.getByRole('button',{name:'Package',exact:true}).click();
  await page.getByRole('button',{name:'Register package',exact:true}).waitFor();
  for(const label of ['style.css','app.js','data.json'])await page.getByLabel(new RegExp(label)).check();
  await page.getByRole('button',{name:'Register package',exact:true}).click();
  await page.getByText('HTML Package · Release 1',{exact:true}).waitFor();
  await page.getByLabel('Interactive preview (trusted)',{exact:true}).check();
  const frame=page.frameLocator('iframe[title="Package preview"]');
  await frame.getByRole('heading',{name:'Browser QA Published'}).waitFor();
  await wait(async()=>await frame.locator('body').getAttribute('data-ready')==='yes','package JS');
  await wait(async()=>await frame.locator('body').getAttribute('data-value')==='synthetic','package JSON');
  await page.getByRole('combobox',{name:'Package source file'}).selectOption('style.css');
  await page.getByRole('textbox',{name:'Package source',exact:true}).fill('h1 {color: rgb(0, 0, 255)}');
  await page.getByText('Package draft saved locally.',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Publish package release',exact:true}).click();
  await page.getByText('HTML Package · Release 2',{exact:true}).waitFor();
  const p=await api(ctx,'materials-v40-package',{id:target.id,resource:rid,packageRevision:1});
  assert.match(p.manifest.files.find(m=>m.path==='style.css').content,/red/);
  await page.getByRole('combobox',{name:'Release'}).selectOption('1');
  await page.getByText('HTML Package · Release 1',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Copy fixed release',exact:true}).click();
  await page.getByText('Fixed package release link copied.',{exact:true}).waitFor();
  const link=await page.evaluate(()=>navigator.clipboard.readText());assert.match(link,/packageRevision=1$/);
  await page.goto(base+link);
  await page.getByText('HTML Package · Release 1',{exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  console.log('PASS real Chromium: Register, draft, publish, pinned link, AI View, Quick Access, multi-file package CSS/JS/JSON, package release history');
  await ctx.close();
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
