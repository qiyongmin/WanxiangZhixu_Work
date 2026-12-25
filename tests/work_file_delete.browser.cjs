/* Destructive acceptance: ONLY a disposable source-only test instance. */
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {chromium}=require(process.env.KB_WORK_PLAYWRIGHT_PATH||'playwright');
const {base,rootId,childId,taskId,deleteId,missingId,sourceDir}=JSON.parse(process.argv[2]);
assert.match(base,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
assert.ok(sourceDir.includes('/kbw-file-delete-browser-'));
const route=id=>base+'/app/n/'+id+'/materials';
(async()=>{
 const browser=await chromium.launch({headless:true});
 try {
  const ctx=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await ctx.newPage();const errors=[],prompts=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>{prompts.push(d.message());void d.accept();});
  const entries=async id=>{const r=await ctx.request.get(base+'/api/work-hub?view=materials-v3&id='+id);assert.ok(r.ok());const d=(await r.json()).data;return ['items','inherited','fileHubRefs','inheritedFileHubRefs'].flatMap(k=>d[k]||[]);};
  const row=fid=>page.locator('li[data-file-id="'+fid+'"]');
  await page.goto(route(rootId));
  await row(deleteId).waitFor();
  await row(deleteId).hover();
  await row(deleteId).locator('summary').click();
  await row(deleteId).getByRole('button',{name:'Delete original and all links…',exact:true}).click();
  await row(deleteId).waitFor({state:'detached'});
  assert.ok(!fs.existsSync(path.join(sourceDir,'delete-me.txt')));
  for(const id of [rootId,childId,taskId]) assert.ok(!(await entries(id)).some(x=>x.fileId===deleteId));
  assert.ok(prompts.some(t=>t.includes('to the trash')));
  // External deletion while the existing gallery is still open.
  await row(missingId).waitFor();
  fs.unlinkSync(path.join(sourceDir,'missing-me.txt'));
  await row(missingId).locator('.gallery-thumb').click();
  await page.getByText('File not found',{exact:true}).waitFor();
  await page.getByRole('button',{name:/Delete original \/ clean up stale links|Clean up missing file and all links/}).click();
  await row(missingId).waitFor({state:'detached'});
  for(const id of [rootId,childId,taskId]) assert.ok(!(await entries(id)).some(x=>x.fileId===missingId));
  assert.ok(prompts.some(t=>t.includes('cannot be found')));
  const fileList=await ctx.request.get(base+'/api/file-hub');assert.ok(fileList.ok());
  assert.ok(!(await fileList.json()).data.files.some(x=>[missingId,deleteId].includes(x.id)));
  await page.goto(base+'/app/n/'+rootId+'/overview');
  await page.locator('.compact-shortcuts>summary').click();
  await page.locator('.qa-row-target').first().waitFor();
  const shortcutRows=page.locator('.compact-shortcuts .l1-icon-strip [data-shortcut-id]');
  assert.equal(await shortcutRows.count(),2);
  const a=await shortcutRows.nth(0).boundingBox(),b=await shortcutRows.nth(1).boundingBox();
  assert.ok(b.y>=a.y+a.height-1,'Quick Access must stack vertically');
  assert.ok(a.height>=64,'Quick Access targets must be large');
  assert.equal(await shortcutRows.nth(0).locator('.qa-row-target').textContent(),'https://example.com/a/long/reference/path');
  for(const width of [820,390,320]){
   await page.setViewportSize({width,height:900});
   const box=await page.locator('.compact-shortcuts>.l1-quick-access').boundingBox();
   assert.ok(box && box.x>=-2 && box.x+box.width<=width+2,'Quick Access overflow at '+width+': '+JSON.stringify(box));
  }
  assert.deepEqual(errors,[]);
  console.log('PASS real Chromium: source deletion, all Materials levels, external missing preview and cleanup, Quick Access vertical responsive details');
  await ctx.close();
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
