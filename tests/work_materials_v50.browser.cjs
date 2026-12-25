'use strict';
const assert=require('node:assert/strict');
const {chromium}=require(process.env.KB_WORK_PLAYWRIGHT_PATH||'playwright');
const base=process.env.KB_WORK_BASE_URL;
assert.ok(base&&base!=='http://127.0.0.1:8001','Isolated test only');
const node='demo-orion';
const route=base+'/app/n/'+node+'/materials';
const api=async(ctx,view,params={})=>{
 const r=await ctx.request.get(base+'/api/work-hub?'+new URLSearchParams({view,id:node,...params}));const j=await r.json();assert.ok(j.ok,JSON.stringify(j));return j.data;
};
(async()=>{
 const browser=await chromium.launch();
 try {
  const ctx=await browser.newContext({viewport:{width:1440,height:900}});
  const page=await ctx.newPage();const errors=[];
  page.on('pageerror',e=>errors.push(e.message));page.on('dialog',d=>d.accept().catch(()=>{}));
  await page.goto(route);
  const input=page.getByLabel('Choose new Material file');
  for(const [name,body] of [['QA_Design_V1.html','<h1>V1 original</h1>'],['QA_Design_V2.html','<h1>V2 original</h1>']]){
   await input.setInputFiles({name,mimeType:'text/html',buffer:Buffer.from(body)});
   await page.getByText('File stored and linked to this level.',{exact:true}).waitFor({timeout:20000});
  }
  const family=page.locator('.material-family-card');
  await family.waitFor({timeout:15000});
  assert.equal(await family.count(),1);
  assert.match(await family.locator('.material-compact-name').innerText(),/V2/);
  const state=await api(ctx,'material-family-list');
  const f=state.families.find(x=>x.title==='QA_Design.html');assert.ok(f);
  assert.equal(f.members.length,2);
  assert.notEqual(f.members[0].fileId,f.members[1].fileId);
  await family.locator('.material-family-toggle').click();
  assert.equal(await family.locator('.material-family-version').count(),2);
  await family.locator('.material-family-version').last().getByRole('button',{name:/V1 ·/}).click();
  await page.locator('.materials-v3-panel').waitFor();
  await page.goto(route+'?family='+f.id+'&follow=latest&scope=current');
  await page.waitForURL(/preview=/);
  assert.match(page.url(),new RegExp(f.members[0].fileId));
  await page.goto(route);
  await page.locator('.material-family-card').waitFor();
  await page.getByRole('searchbox',{name:'Search Materials'}).fill('QA_Design_V1.html');
  await page.waitForTimeout(600);
  assert.match(await page.locator('.material-family-card .material-compact-name').innerText(),/V1/);
  await page.getByRole('searchbox',{name:'Search Materials'}).fill('');
  await page.waitForTimeout(600);
  for(const width of [1440,820,390,320]){
   await page.setViewportSize({width,height:900});
   await page.locator('.material-family-card').waitFor();
   const dimensions=await page.evaluate(()=>({w:document.documentElement.clientWidth,s:document.documentElement.scrollWidth}));
   assert.ok(dimensions.s<=dimensions.w+8,JSON.stringify(dimensions));
  }
  await page.setViewportSize({width:1440,height:900});
  const icon=family.locator('.material-format-icon');
  const appearance=await icon.evaluate(el=>({bg:getComputedStyle(el).backgroundColor,fg:getComputedStyle(el).color,height:el.getBoundingClientRect().height}));
  assert.equal(appearance.bg,'rgb(103, 65, 181)');
  assert.equal(appearance.fg,'rgb(255, 255, 255)');
  assert.ok(appearance.height<=24);
  await page.getByLabel('Manage',{exact:true}).click();
  await page.getByRole('button',{name:'Document Families',exact:true}).click();
  await page.getByRole('button',{name:'Move whole series to trash…',exact:true}).click();
  let retired;
  for(let i=0;i<80;i++){
    retired=await api(ctx,'material-family-list');
    if(retired.families.find(x=>x.id===f.id).members.length===0)break;
    const alert=page.locator('dialog [role=alert]');
    if(await alert.count())throw new Error(await alert.first().innerText());
    await page.waitForTimeout(200);
  }
  assert.equal(retired.families.find(x=>x.id===f.id).members.length,0);
  assert.deepEqual(errors,[]);
  console.log('PASS isolated upload V1/V2, one family card, old-version search, exact preview and Follow Latest, colored file type, whole-family trash, four widths');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
