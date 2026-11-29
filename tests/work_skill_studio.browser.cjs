/* V3 acceptance: disposable source-only instance, synthetic resources only. */
const assert=require('node:assert/strict');
const {chromium}=require(process.env.KB_WORK_PLAYWRIGHT_PATH||'playwright');
const [base,root]=process.argv.slice(2);
assert.match(base,/^http:\/\/127\.0\.0\.1:[0-9]+$/);
assert.ok(root.includes('/kb-work-clean-gitlab-'));
(async()=>{
 const browser=await chromium.launch({headless:true});
 try {
  const ctx=await browser.newContext({viewport:{width:1440,height:900},acceptDownloads:true});
  const page=await ctx.newPage(),errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  page.on('dialog',d=>void d.accept());
  await page.goto(base+'/app/resources/skills');
  const api=async(body,query='')=>{const r=await page.evaluate(async({body,query})=>{const p=await fetch('/api/resources/v1'+query,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{});return {status:p.status,json:await p.json()};},{body,query});assert.equal(r.status,200,JSON.stringify(r.json));assert.ok(r.json.ok,JSON.stringify(r.json));return r.json.data;};
  const item=await api({action:'create-draft',name:'Studio acceptance demo',type:'skill',files:{'SKILL.md':'---\nname: studio-demo\ndescription: Demo\n---\n# Studio demo','references/demo.html':'<h1>Preview demo</h1><button onclick="this.textContent=\'Changed\'">Run</button>'}});
  await page.goto(base+'/app/resources/'+item.id);
  await page.getByRole('button',{name:'New folder',exact:true}).click();
  await page.getByLabel('Relative path').fill('references/nested');
  await page.getByRole('button',{name:'Confirm',exact:true}).click();
  await page.getByRole('button',{name:'New file',exact:true}).click();
  await page.getByLabel('Relative path').fill('references/nested/guide.md');
  await page.getByRole('button',{name:'Confirm',exact:true}).click();
  await page.getByLabel('Edit references/nested/guide.md').fill('# Acceptance guide');
  await page.getByRole('button',{name:'preview',exact:true}).click();
  await page.frameLocator('iframe[title="references/nested/guide.md Safe Preview"]').getByRole('heading',{name:'Acceptance guide'}).waitFor();
  await page.getByPlaceholder('Usage tips, feedback, or improvement ideas…').fill('Private acceptance notes');
  await page.getByRole('button',{name:'Save comments & origin'}).click();
  await page.getByRole('button',{name:'Add link',exact:true}).click();
  await page.getByLabel('Title',{exact:true}).fill('Reference demo');
  await page.getByLabel('URL',{exact:true}).fill('https://example.invalid/docs');
  await page.getByRole('button',{name:'Save link',exact:true}).click();
  await page.getByRole('link',{name:'Reference demo'}).waitFor();
  await page.getByRole('button',{name:'demo.html',exact:true}).click();
  await page.getByRole('button',{name:'preview',exact:true}).click();
  await page.frameLocator('iframe[title="references/demo.html Safe Preview"]').getByRole('heading',{name:'Preview demo'}).waitFor();
  const safe=page.frameLocator('iframe[title="references/demo.html Safe Preview"]');
  assert.equal(await safe.locator('button').count(),0);
  for(const width of [1440,820,390,320]){
   await page.setViewportSize({width,height:900});
   const box=await page.locator('.skill-file-workspace').first().boundingBox();
   assert.ok(box && box.width<=width+2,'workspace overflow '+width+': '+JSON.stringify(box));
  }
  await page.setViewportSize({width:1440,height:900});
  const create=page.getByRole('button',{name:'Create version',exact:true});
  await page.getByPlaceholder('1.2.0').fill('3.0.0');
  await create.click({timeout:15000});
  await page.getByRole('heading',{name:'Version library'}).waitFor();
  const download=page.waitForEvent('download');
  await page.getByRole('button',{name:'Export',exact:true}).click();
  assert.equal((await download).suggestedFilename(),'studio-demo-v3.0.0.zip');
  const detail=await api(null,'?view=detail&id='+item.id);
  assert.equal(detail.versions[0].label,'3.0.0');
  const v=await api(null,'?view=version&id='+detail.versions[0].id);
  assert.equal(v.files['references/nested/guide.md'],'# Acceptance guide');
  assert.ok(v.directories.includes('references/nested'));
  const meta=await api(null,'?view=skill-studio-catalog');assert.equal(meta[item.id].comments,'Private acceptance notes');
  await page.goto(base+'/app/resources/skills');
  await page.getByRole('button',{name:'Delete Studio acceptance demo',exact:true}).click();
  await page.getByRole('button',{name:'Delete Studio acceptance demo',exact:true}).waitFor({state:'detached'});
  await page.getByRole('button',{name:'Recycle Bin',exact:true}).click();
  await page.getByRole('button',{name:'Restore',exact:true}).click();
  await page.getByRole('button',{name:'Close Recycle Bin',exact:true}).click();
  await page.getByRole('button',{name:'Delete Studio acceptance demo',exact:true}).waitFor();
  for(const module of ['prompts','mcp','agents']){
   await page.goto(base+'/app/resources/'+module);
   await page.getByRole('button',{name:'Add link',exact:true}).click();
   await page.getByLabel('Title',{exact:true}).fill('Demo '+module);
   await page.getByLabel('URL',{exact:true}).fill('https://example.invalid/'+module);
   await page.getByRole('button',{name:'Save link',exact:true}).click();
   await page.getByRole('link',{name:'Demo '+module,exact:true}).waitFor();
  }
  // V3.1: grouping and layout use real persisted source metadata.
  await api({action:'create-draft',name:'External acceptance one',type:'skill',category:'Engineering',source:{type:'url',uri:'https://github.com/demo-author/example'},files:{'SKILL.md':'---\nname: external-one\ndescription: External demo\n---\n# External'}});
  await api({action:'create-draft',name:'External acceptance two',type:'skill',category:'Productivity',source:{type:'github',repository:'demo-author/skills'},files:{'SKILL.md':'---\nname: external-two\ndescription: External demo\n---\n# External'}});
  await page.goto(base+'/app/resources/skills');
  const external=page.locator('.skill-origin-section.is-external .skill-section-toggle');
  await external.waitFor();
  assert.equal(await external.getAttribute('aria-expanded'),'false');
  assert.equal(await page.locator('.skill-origin-section.is-external .skill-glass-card').count(),0);
  await external.click();
  const author=page.locator('.skill-group-toggle').filter({hasText:'demo-author'});
  await author.waitFor();assert.equal(await author.getAttribute('aria-expanded'),'false');
  await author.click();assert.equal(await page.locator('.skill-origin-section.is-external .skill-glass-card').count(),2);
  await page.getByLabel('Group external skills by').selectOption('category');
  await page.locator('.skill-group-toggle').filter({hasText:'Engineering'}).waitFor();
  assert.equal(await page.locator('.skill-origin-section.is-external .skill-glass-card').count(),0);
  await page.getByLabel('Search resources').fill('External acceptance two');
  await page.getByRole('button',{name:'Delete External acceptance two',exact:true}).waitFor();
  assert.equal(await page.locator('.skill-glass-card').count(),1);
  const card=page.locator('.skill-glass-card').first();
  const button=card.getByRole('button',{name:'Delete External acceptance two',exact:true});
  assert.equal((await button.textContent()).trim(),'');
  for(const width of [1440,820,390,320]){
    await page.setViewportSize({width,height:900});
    // Allow the shell's animated sidebar/grid transition to settle.
    await page.waitForTimeout(300);
    const bounds=await card.boundingBox();const bin=await button.boundingBox();
    assert.ok(bounds && bounds.x>=-1 && bounds.x+bounds.width<=width+2,'card overflow '+width+': '+JSON.stringify(bounds));
    assert.ok(bin && bin.x+bin.width<=bounds.x+bounds.width+1 && bin.y+bin.height<=bounds.y+bounds.height+1,'delete outside card '+width);
    const tabs=await page.locator('.skill-module-tabs').boundingBox();
    assert.ok(tabs&&tabs.width<=width+2,'tabs overflow '+width);
  }
  await page.setViewportSize({width:1440,height:900});
  await page.waitForTimeout(300);
  const dest=await card.locator('.resources-card-title').getAttribute('href');
  const bounds=await card.boundingBox();
  await page.mouse.click(bounds.x+20,bounds.y+bounds.height/2);
  await page.waitForURL(url=>url.pathname===dest);
  assert.deepEqual(errors,[]);
  console.log('PASS real Chromium: tree, Markdown, HTML safe preview, comments, all useful link scopes, autosave, custom version ZIP, recycle drawer restore, V3.1 grouping, search, full card navigation, 4 widths');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
