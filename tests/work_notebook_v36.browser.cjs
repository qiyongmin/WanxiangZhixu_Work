'use strict';
/* Actual Chromium against a local synthetic isolated Work instance.
   Production mode is strictly GET-only. No private data in output. */
const assert=require('node:assert/strict');
const {chromium}=require(process.env.KB_WORK_PLAYWRIGHT_PATH||'playwright');
const base=process.env.KB_WORK_BASE_URL||'http://127.0.0.1:8001';
const readonly=process.env.KB_WORK_V36_READONLY==='1';
const api=async(ctx,view,params={})=>{
  const r=await ctx.request.get(base+'/api/work-hub?'+new URLSearchParams({view,...params}));
  assert.ok(r.ok(),view+' '+r.status());return (await r.json()).data;
};
const wait=async(fn,label)=>{
  for(let i=0;i<50;i++){const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,150));}
  throw Error('Timed out: '+label);
};
(async()=>{
 const browser=await chromium.launch({headless:true});
 try{
  const probe=await browser.newContext();
  assert.equal((await api(probe,'notebook-v36-status')).ready,true);
  const tree=await api(probe,'tree');
  let target=null,timeline=null,refs=null,emptyTarget=null;
  for(const n of tree.nodes.filter(x=>x.depth===1)){
    const t=await api(probe,'notebook-v36-events',{id:n.id});
    const r=await api(probe,'notebook-v36-reference-tree',{id:n.id});
    if(t.items.length&&r.items.length&&(!target||!refs.items.length)){target=n;timeline=t;refs=r;}
    if(t.items.length&&!target){target=n;timeline=t;refs=r;}
    if(!emptyTarget&&t.total===0&&(await api(probe,'notebook-v36-events',{id:n.id,archived:'1',limit:1})).total===0)emptyTarget=n;
    if(target&&refs.items.length&&emptyTarget)break;
  }
  assert.ok(target&&timeline.items.length,'Need a project with events');
  if(!readonly)assert.equal(target.id,'demo-orion','Write tests only allowed on synthetic fixture');
  const first=await api(probe,'notebook-v36-event',{id:target.id,event:timeline.items[0].eventId});
  const path='/app/n/'+encodeURIComponent(target.id)+'/notes';
  await probe.close();
  for(const width of [1440,820,390,320]){
    const ctx=await browser.newContext({viewport:{width,height:900}});
    const page=await ctx.newPage();const errors=[],writes=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(r.method()!=='GET')writes.push(r.method()+' '+r.url());});
    await page.goto(base+path+'?view=timeline');
    const current=await api(ctx,'notebook-v36-events',{id:target.id,source:target.id});
    const currentButton=page.getByRole('button',{name:'L1 Only',exact:true});
    await currentButton.waitFor();
    assert.equal(await currentButton.getAttribute('aria-pressed'),'true');
    await wait(async()=>JSON.stringify(await page.locator('.kbw-journal-row').evaluateAll(rows=>rows.map(r=>r.dataset.eventId)))===JSON.stringify(current.items.map(i=>i.eventId)),'current-level Events');
    await page.getByRole('button',{name:'+ Workstreams',exact:true}).click();
    const workstreams=await api(ctx,'notebook-v36-events',{id:target.id,scope:'workstreams'});
    await wait(async()=>JSON.stringify(await page.locator('.kbw-journal-row').evaluateAll(rows=>rows.map(r=>r.dataset.eventId)))===JSON.stringify(workstreams.items.map(i=>i.eventId)),'workstream Events');
    await page.getByRole('button',{name:'+ All Tasks',exact:true}).click();
    await wait(async()=>JSON.stringify(await page.locator('.kbw-journal-row').evaluateAll(rows=>rows.map(r=>r.dataset.eventId)))===JSON.stringify(timeline.items.map(i=>i.eventId)),'aggregate Events');
    const timelineRow=page.locator('.kbw-journal-row').filter({has:page.locator('button')}).first();
    await timelineRow.waitFor({timeout:18000});
    assert.equal(await page.locator('.kbw-journal-composer').count(),0,'Timeline must not automatically open Event detail');
    assert.ok(await page.locator('.kbw-journal-row time').count(),'Chronological nodes must show dates');
    await timelineRow.locator('button').click();
    await page.locator('.kbw-journal-composer').waitFor({timeout:18000});
    assert.equal(await page.getByLabel('Event title',{exact:true}).inputValue(),first.title);
    if(width>600){
      const left=await page.locator('.kbw-journal-sidebar').boundingBox();
      const right=await page.locator('.kbw-journal-canvas').boundingBox();
      assert.ok(left&&right&&left.x+left.width<=right.x+2,'Timeline must be left of Event detail');
      assert.equal(await page.locator('.kbw-journal-row button[aria-current=true]').count(),1);
    }else{
      assert.equal(await page.locator('.kbw-journal-sidebar').isVisible(),false);
      await page.getByRole('button',{name:'← Timeline'}).click();
      await timelineRow.waitFor();
      await timelineRow.locator('button').click();
      await page.locator('.kbw-journal-composer').waitFor();
    }
    assert.equal(await page.locator('.kbw-journal-new').count(),1);
    assert.equal(await page.getByRole('button',{name:'Quick Capture',exact:true}).count(),0);
    assert.equal(await page.getByRole('button',{name:'Add Page',exact:true}).count(),0);
    await page.locator('.kbw-journal-editor-body .note-editor').waitFor({timeout:15000});
    assert.equal(await page.locator('.kbw-journal-editor-body .note-editor').count(),1);
    assert.ok(await page.getByLabel('Event Date',{exact:true}).isVisible(),'Event Date must be always visible');
    assert.ok(await page.getByLabel('Type',{exact:true}).isVisible(),'Event Type must be always visible');
    assert.equal(await page.locator('.kbw-journal-fields input[type=time]').count(),0,'No optional time input');
    assert.equal(await page.locator('.kbw-journal-fields').getByLabel('Timezone',{exact:true}).count(),0);
    const toolbar=page.locator('.event-formatting [role=toolbar]').first();
    await toolbar.waitFor({state:'visible'});
    const editorBox=await page.locator('.kbw-journal-editor-body .note-editor').boundingBox();
    const bodyBox=await page.locator('.kbw-journal-editor-body').boundingBox();
    assert.ok(editorBox&&bodyBox&&editorBox.width>=bodyBox.width-4,'Event editor should fill the available width');
    assert.ok(editorBox.height>=350,'Event body must be generously sized');
    assert.equal(await page.locator('textarea[aria-label="Event title"]').count(),1,'Glass title uses wrapping text area');
    const references=page.locator('.kbw-journal-references');
    if(!await references.evaluate(el=>el.open))await references.locator('summary').click();
    await page.getByRole('button',{name:/^Link Pages/}).click();
    await page.locator('.kbw-journal-picker-panel').waitFor();
    if(refs.items.length)assert.ok(await page.locator('.kbw-journal-tree-item').count()>=1);
    await page.getByRole('button',{name:/Confirm selection/}).click();
    await page.getByRole('button',{name:'History',exact:true}).click();
    await page.getByText('Body revisions',{exact:true}).waitFor();
    const size=await page.evaluate(()=>({client:document.documentElement.clientWidth,scroll:document.documentElement.scrollWidth}));
    assert.ok(size.scroll<=size.client+8,'Overflow at '+width+' '+JSON.stringify(size));
    await page.goto(base+path+'?page='+first.body.id);
    await page.locator('.kbw-journal-composer').waitFor();
    await wait(()=>page.url().includes('event='+first.id),'legacy Page URL');
    assert.equal(await page.getByLabel('Event title',{exact:true}).inputValue(),first.title);
    if(refs.items.length){
      const ref=refs.items[0];
      await page.goto(base+'/app/n/'+ref.owner_id+'/notes?page='+ref.id);
      await page.locator('.notebook-page-stage .notebook-editor').waitFor();
      assert.equal(await page.locator('.kbw-journal-composer').count(),0);
    }
    if(emptyTarget){
      await page.goto(base+'/app/n/'+encodeURIComponent(emptyTarget.id)+'/notes?view=timeline');
      await page.locator('.kbw-journal-empty').waitFor();
      assert.equal(await page.getByRole('button',{name:'New Event',exact:true}).count(),1);
      assert.equal(await page.locator('.kbw-journal-sidebar,.kbw-journal-canvas').count(),0,'Empty timeline must not display blank panels');
      const notebook=await page.locator('.notebook-v3').boundingBox();
      const heading=await page.locator('.notebook-section-heading').boundingBox();
      const button=await page.locator('.kbw-journal-new').boundingBox();
      const scopeBox=await page.locator('.kbw-journal-scope').boundingBox();
      assert.ok(notebook&&heading&&button&&scopeBox);
      assert.ok(heading.y-notebook.y<=5,'Section tabs must be top-aligned');
      assert.ok(heading.height<=70,'Section header must not stretch in empty state');
      assert.ok(button.y-(heading.y+heading.height)<=30,'New Event must be top-aligned');
      assert.ok(scopeBox.y-(heading.y+heading.height)<=90,'Timeline scope must be top-aligned');
    }
    assert.deepEqual(errors,[],'runtime errors at '+width);
    assert.deepEqual(writes,[],'readonly navigation issued a write');
    console.log('PASS '+width+'px left Timeline/right Event details, node selection, references, history, legacy Page URL, ordinary Page'+(emptyTarget?', empty New Event':'') );
    await ctx.close();
  }
  if(readonly){
    const ctx=await browser.newContext({viewport:{width:1440,height:900}});
    const page=await ctx.newPage();
    for(const depth of [2,3]){
      const n=tree.nodes.find(n=>n.depth===depth&&((depth===2&&['workstream','campaign'].includes(n.kind))||(depth===3&&['task','action'].includes(n.kind))));
      if(!n)continue;
      await page.goto(base+'/app/n/'+encodeURIComponent(n.id)+'/notes?view=timeline');
      await page.getByRole('button',{name:'New Event',exact:true}).waitFor();
      const current=await api(ctx,'notebook-v36-events',{id:n.id,scope:'current'});
      await wait(async()=>JSON.stringify(await page.locator('.kbw-journal-row').evaluateAll(rows=>rows.map(r=>r.dataset.eventId)))===JSON.stringify(current.items.map(i=>i.eventId)),'level '+depth+' own Events');
      assert.equal(await page.locator('.kbw-journal-scope button').count(),depth===2?2:0);
      if(depth===2){
        await page.getByRole('button',{name:'+ All Tasks',exact:true}).click();
        const aggregate=await api(ctx,'notebook-v36-events',{id:n.id,scope:'descendants'});
        await wait(async()=>JSON.stringify(await page.locator('.kbw-journal-row').evaluateAll(rows=>rows.map(r=>r.dataset.eventId)))===JSON.stringify(aggregate.items.map(i=>i.eventId)),'L2 descendant Events');
        assert.equal(await page.locator('.kbw-journal-origin').count(),aggregate.items.length);
      }
      console.log('PASS L'+depth+' scope controls and exact owner/descendant event IDs');
    }
    await ctx.close();
    // Directly exercise existing structured Event links and pinned email cards,
    // without opening a private URL, downloading mail, or launching Windows.
    const requestedTitle=process.env.KB_WORK_QA_NODE_TITLE;
    const compliance=requestedTitle&&tree.nodes.find(n=>n.title.toLowerCase()===requestedTitle.toLowerCase());
    if(requestedTitle)assert.ok(compliance,'Requested QA node not found');
    if(compliance){
      const ctx=await browser.newContext({viewport:{width:1440,height:900}});
      const page=await ctx.newPage();
      const t=await api(ctx,'notebook-v36-events',{id:compliance.id,source:compliance.id});
      for(const item of t.items){
        const e=await api(ctx,'notebook-v36-event',{id:compliance.id,event:item.eventId});
        const nodes=[];const walk=n=>{nodes.push(n);(n.content||[]).forEach(walk);};
        if(e.body.documentJson)walk(e.body.documentJson);
        const mail=nodes.find(n=>n.type==='fileAttachment'&&n.attrs.kind==='email');
        const link=nodes.flatMap(n=>n.marks||[]).find(m=>m.type==='link'&&/^https?:\/\//.test(m.attrs.href));
        if(!mail||!link)continue;
        await page.addInitScript(()=>{window.__openedNoteLink=null;window.open=(url)=>{window.__openedNoteLink=url;return null;};});
        let posted=null;const writes=[];
        await page.route('**/api/file-hub/open-native',async route=>{
          posted=route.request().postDataJSON();
          await route.fulfill({status:200,contentType:'application/json',body:JSON.stringify({ok:true,data:{requested:true}})});
        });
        page.on('request',r=>{if(r.method()!=='GET'&&!r.url().endsWith('/api/file-hub/open-native'))writes.push(r.method());});
        await page.goto(base+'/app/n/'+encodeURIComponent(compliance.id)+'/notes?view=timeline&event='+e.id);
        const anchor=page.locator('.kbw-v35-content a').filter({hasText:''});
        await anchor.first().waitFor();
        const hrefs=await anchor.evaluateAll(items=>items.map(a=>a.getAttribute('href')));
        assert.ok(hrefs.includes(link.attrs.href),'Existing link rendered');
        await anchor.nth(hrefs.indexOf(link.attrs.href)).click();
        const original=new URL(link.attrs.href);
        const match=/^\/mail\/(?:inbox|sentitems|drafts|deleteditems|archive|junkemail)\/id\/([^/]+)\/?$/i.exec(original.pathname);
        let expected=link.attrs.href;
        if(match&&['outlook.cloud.microsoft','outlook.office.com','outlook.office365.com'].includes(original.hostname)&&!original.search&&!original.hash){
          const id=encodeURIComponent(decodeURIComponent(match[1]));
          expected=original.origin+'/mail/deeplink/read/'+id+'?ItemID='+id+'&exvsurl=1&viewmodel=ReadMessageItem';
        }
        assert.ok(await page.evaluate(expected=>window.__openedNoteLink===expected,expected),'Existing link activation failed');
        await page.locator('.kbw-v35-content [data-kbw-attachment]').filter({hasText:mail.attrs.name}).click();
        const dialog=page.locator('dialog.kbw-note-attachment-dialog');
        await dialog.waitFor();
        const download=dialog.getByRole('link',{name:'Download original'});
        assert.ok((await download.getAttribute('href')).includes('revision='+mail.attrs.pinnedRevision));
        await dialog.getByText(/Outlook MSG/).waitFor();
        await dialog.getByRole('button',{name:/Open in Windows/}).click();
        await wait(()=>posted,'native request');
        assert.deepEqual(posted,{fileId:mail.attrs.fileId,expectedRevision:mail.attrs.pinnedRevision});
        await dialog.getByRole('button',{name:'Close attachment'}).click();
        const after=await api(ctx,'notebook-v36-event',{id:compliance.id,event:e.id});
        assert.equal(after.revision,e.revision);assert.equal(after.body.revision,e.body.revision);
        assert.deepEqual(writes,[]);
        console.log('PASS selected existing Event: direct link activation, pinned MSG dialog, exact revision download/native request; original revisions unchanged');
        break;
      }
      await ctx.close();
    }
    return;
  }
  const ctx=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await ctx.newPage();const errors=[];let prompts=0;
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>{prompts++;d.accept(d.type()==='prompt'?'Browser QA event':undefined).catch(()=>{});});
  await page.goto(base+path+'?view=timeline');
  await page.getByRole('button',{name:'+ All Tasks',exact:true}).click();
  await page.getByRole('button',{name:'New Event',exact:true}).click();
  await page.getByRole('region',{name:'New Event form'}).waitFor();
  await page.getByLabel('Event title',{exact:true}).fill('Browser QA event');
  await page.locator('.kbw-journal-meta select').selectOption('decision');
  const editor=page.locator('[data-v35-editor="true"]');
  await editor.waitFor();await editor.fill('Browser QA body — synthetic only');
  await page.locator('.kbw-journal-composer input[type=file]').last().setInputFiles({name:'qa-synthetic.txt',mimeType:'text/plain',buffer:Buffer.from('Synthetic QA attachment')});
  await page.getByText(/attachment inserted at the cursor/).waitFor();
  // Use a real synthetic PNG and exercise the selected image controls and pointer resize.
  const png=await page.evaluate(()=>{
    const canvas=document.createElement('canvas');canvas.width=120;canvas.height=300;
    const context=canvas.getContext('2d');context.fillStyle='#399eaa';context.fillRect(0,0,120,300);
    return canvas.toDataURL('image/png').split(',')[1];
  });
  await page.locator('.kbw-journal-composer input[accept*="image/png"]').setInputFiles({name:'qa-image.png',mimeType:'image/png',buffer:Buffer.from(png,'base64')});
  const image=editor.locator('.kbw-note-image img');
  await image.waitFor();
  assert.equal(await editor.locator('.kbw-note-image').getAttribute('data-wrap'),'left','New images should allow adjacent text by default');
  await image.click();
  const imageActions=page.getByRole('group',{name:'Selected image actions'});
  await imageActions.getByRole('button',{name:'left',exact:true}).click();
  const imageBefore=await image.boundingBox();
  assert.ok(imageBefore&&imageBefore.width>100);
  const resize=editor.locator('.kbw-note-image-resize');
  await resize.waitFor({state:'visible'});
  await resize.scrollIntoViewIfNeeded();
  const grip=await resize.boundingBox();
  assert.ok(grip);
  await page.mouse.move(grip.x+grip.width/2,grip.y+grip.height/2);
  await page.mouse.down();await page.mouse.move(grip.x+grip.width/2+60,grip.y+grip.height/2,{steps:5});await page.mouse.up();
  const imageAfter=await image.boundingBox();
  assert.ok(imageAfter&&imageAfter.width>imageBefore.width+30,'Image should grow after pointer resize: '+JSON.stringify({imageBefore,imageAfter,grip}));
  assert.ok(Math.abs(imageAfter.width/imageAfter.height-.4)<0.03,'Image should preserve aspect ratio');
  await imageActions.getByRole('button',{name:'right',exact:true}).click();
  assert.equal(await editor.locator('.kbw-note-image').getAttribute('data-align'),'right');
  await imageActions.getByRole('button',{name:'Wrap left',exact:true}).click();
  await imageActions.getByRole('button',{name:'Write beside',exact:true}).click();
  await page.keyboard.type('Text beside a tall picture. This is editable content.');
  const checkWrap=async(side)=>{
    const layout=await editor.evaluate(el=>{
      const image=el.querySelector('.kbw-note-image img').getBoundingClientRect();
      const p=[...el.querySelectorAll('p')].find(p=>p.textContent.includes('Text beside a tall picture.'));
      const range=document.createRange();range.setStart(p.firstChild,0);range.setEnd(p.firstChild,4);
      const text=range.getBoundingClientRect();
      return {image:{x:image.x,y:image.y,right:image.right,bottom:image.bottom},text:{x:text.x,y:text.y,right:text.right,bottom:text.bottom}};
    });
    assert.ok(layout.text.y>=layout.image.y-16 && layout.text.y<layout.image.bottom,'Text and image should share vertical space: '+JSON.stringify(layout));
    assert.ok(side==='left'?layout.text.x>=layout.image.right:layout.text.right<=layout.image.x,'Text must be beside the picture: '+JSON.stringify(layout));
  };
  await checkWrap('left');
  await image.click();
  await imageActions.getByRole('button',{name:'Wrap right',exact:true}).click();
  await checkWrap('right');
  // The canonical saved HTML and JSON are checked below, not a particular attachment widget label.
  const draftReferences=page.locator('.kbw-journal-references');
  if(!await draftReferences.evaluate(el=>el.open))await draftReferences.locator('summary').click();
  await page.getByRole('button',{name:/^Link Pages/}).click();
  await page.locator('.kbw-journal-picker-panel').waitFor();
  await page.getByRole('searchbox',{name:'Search Link Pages'}).fill('Welcome to Orion');
  await page.locator('.kbw-journal-tree-item input[type=checkbox]').first().check();
  await page.getByRole('button',{name:/Confirm selection/}).click();
  assert.equal(prompts,0,'New Event creation must not use browser prompts');
  const before=(await api(ctx,'notebook-v36-events',{id:target.id})).total;
  assert.equal(before,timeline.total,'draft leaked into Timeline');
  await page.getByRole('button',{name:'Save Event',exact:true}).click();
  const created=await wait(async()=>{
    const t=await api(ctx,'notebook-v36-events',{id:target.id,q:'Browser QA event'});
    return t.items[0];
  },'first save');
  await wait(()=>page.url().includes('event='+created.eventId),'first save canonical route');
  let saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});
  assert.equal(saved.kind,'decision');assert.equal(saved.pageIds.length,1);assert.match(saved.body.html,/Browser QA body/);assert.match(saved.body.html,/qa-synthetic.txt/);assert.ok(saved.body.documentJson);
  const savedImage=saved.body.documentJson.content.find(n=>n.type==='image');
  assert.ok(savedImage,'Image survives first Event save');
  assert.equal(savedImage.attrs.align,'right');
  assert.ok(savedImage.attrs.width>120);
  assert.equal(savedImage.attrs.wrap,'right');
  assert.match(saved.body.html,/Text beside a tall picture/);
  assert.match(saved.body.html,/data-wrap="right"/);
  assert.match(saved.body.html,/data-align="right"/);
  await page.reload();
  await editor.locator('.kbw-note-image img').waitFor();
  assert.equal(await editor.locator('.kbw-note-image img').getAttribute('width'),String(savedImage.attrs.width));
  assert.equal(await editor.locator('.kbw-note-image').getAttribute('data-align'),'right');
  assert.equal(await editor.locator('.kbw-note-image').getAttribute('data-wrap'),'right');
  await checkWrap('right');
  // Move an existing floating image to another document position by native drag.
  const source=await editor.locator('.kbw-note-image img').boundingBox();
  const firstPara=await editor.locator('p').first().boundingBox();
  assert.ok(source&&firstPara);
  await editor.locator('p').first().scrollIntoViewIfNeeded();
  await editor.locator('.kbw-note-image img').dragTo(editor.locator('p').first(),{targetPosition:{x:1,y:2}});
  await wait(async()=>{
    saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});
    return saved.body.documentJson.content[0]?.type==='image';
  },'native image drag to beginning');
  assert.equal(saved.body.documentJson.content[0].attrs.refId,savedImage.attrs.refId);
  assert.equal(saved.body.documentJson.content.filter(n=>n.type==='image').length,1);
  // Drag again from a non-selected picture; Ctrl (Windows copy modifier) must not duplicate it.
  const lastParagraph=editor.locator('p').filter({hasText:'Text beside a tall picture.'});
  await lastParagraph.click();
  await page.keyboard.down('Control');
  try { await editor.locator('.kbw-note-image img').dragTo(lastParagraph,{targetPosition:{x:5,y:20}}); }
  finally {await page.keyboard.up('Control');}
  await wait(async()=>{
    saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});
    return saved.body.documentJson.content[0]?.type!=='image';
  },'repeat image drag with copy modifier');
  const moved=saved.body.documentJson.content.filter(n=>n.type==='image');
  assert.equal(moved.length,1);
  assert.deepEqual(moved[0].attrs,savedImage.attrs);
  await page.reload();
  await editor.locator('.kbw-note-image img').waitFor();
  assert.equal(await editor.locator('.kbw-note-image img').count(),1);
  assert.match(saved.body.html,/qa-synthetic.txt/);
  console.log('PASS real browser tall image, resize, both wrap sides, editable text beside image, save and reload, native drag');
  await page.getByLabel('Event title',{exact:true}).fill('Browser QA event revised');
  await wait(async()=>{saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});return saved.title.endsWith('revised');},'auto save');
  await page.getByRole('button',{name:'History',exact:true}).click();
  await page.getByText('Unified revisions',{exact:true}).waitFor();
  const historic=page.locator('.kbw-journal-history details').filter({hasText:/Event 1 · Body/}).first();
  await historic.locator('summary').click();
  await historic.getByRole('button',{name:'Restore this revision'}).click();
  await wait(async()=>{saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});return saved.title==='Browser QA event'&&saved.revision>2;},'restore historic revision');
  await page.getByLabel('Event title',{exact:true}).waitFor();
  await page.getByRole('button',{name:'Archive',exact:true}).click();
  await wait(async()=>{saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});return saved.archivedAt;},'archive');
  await page.getByRole('button',{name:'Restore Event',exact:true}).click();
  await wait(async()=>{saved=await api(ctx,'notebook-v36-event',{id:target.id,event:created.eventId});return !saved.archivedAt;},'restore');
  await page.getByRole('button',{name:'New Event',exact:true}).click();
  await page.getByRole('region',{name:'New Event form'}).waitFor();
  await page.getByLabel('Event title',{exact:true}).fill('Cancelled draft');
  await page.locator('.kbw-journal-composer input[type=file]').last().setInputFiles({name:'qa-recover.txt',mimeType:'text/plain',buffer:Buffer.from('Recoverable draft file')});
  await page.getByText(/attachment inserted at the cursor/).waitFor();
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await wait(()=>!page.url().includes('draft='),'cancel route');
  assert.equal((await api(ctx,'notebook-v36-events',{id:target.id,q:'Cancelled draft'})).total,0);
  await page.getByRole('button',{name:'New Event',exact:true}).click();
  await page.getByRole('region',{name:'New Event form'}).waitFor();
  const recoveryDraft=new URL(page.url()).searchParams.get('draft');
  const staged=await api(ctx,'notebook-v35-staged',{id:target.id,page:recoveryDraft});
  assert.ok(staged.items.some(i=>i.name==='qa-recover.txt'),'cancelled draft attachment is recoverable');
  await page.getByRole('button',{name:'Cancel',exact:true}).click();
  await wait(()=>!page.url().includes('draft='),'cancel recovery draft');
  assert.deepEqual(errors,[],'browser write scenario runtime errors');
  console.log('PASS synthetic actual browser New Event, rich body, attachment upload/recovery, reference selection, first save, auto-save, revision restore, archive/restore and Cancel');
  await ctx.close();
 }finally{await browser.close();}
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
