/* Capture real pages in an isolated synthetic workspace. No live instance. */
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require(process.env.KB_WORK_PLAYWRIGHT_PATH || 'playwright');
const { base, dataset, output } = JSON.parse(process.argv[2]);
assert.match(base, /^http:\/\/127\.0\.0\.1:[0-9]+$/);
const project = '/app/n/' + encodeURIComponent(dataset.rootId);
const views = [
  ['cockpit','/app/?view=overview','.cockpit-overview'],
  ['kanban','/app/?view=board','.cockpit-board','Board','.kanban-card'],
  ['tasks',project+'/overview','.tasks-toolbar','List','.task-list'],
  ['project',project+'/overview','.l1-canvas-workstream-card'],
  ['notebook',project+'/notes?page='+encodeURIComponent(dataset.pageId),'.notebook-v3'],
  ['timeline',project+'/notes?view=timeline&event='+encodeURIComponent(dataset.eventId),'.kbw-journal-composer'],
  ['materials',project+'/materials','.materials-v40'],
  ['ai-resources','/app/resources/skills','.resources-library'],
];
(async () => {
  const browser = await chromium.launch({ headless:true });
  try {
    async function capture(name, route, selector, button, after, options={}) {
      const context=await browser.newContext({viewport:{width:1600,height:1000},
        colorScheme:'light',deviceScaleFactor:1,...options});
      try {
        const denied=[],errors=[];
        await context.route('**/*',async r=>{
          const url=r.request().url();
          if (/^https?:/.test(url)&&!url.startsWith(base+'/')) {denied.push(new URL(url).hostname); return r.abort();}
          return r.continue();
        });
        await context.addInitScript(()=>localStorage.setItem('kbw:v1:tree-expanded', JSON.stringify(['sec-initiatives','sec-team-management','sec-knowledge','sec-projects'])));
        const page=await context.newPage();
        page.on('pageerror',e=>errors.push(e.message));
        await page.goto(base+route,{waitUntil:'domcontentloaded'});
        await page.locator(selector).first().waitFor({state:'visible',timeout:20000});
        if(button) {
          const control=page.locator('.tasks-toolbar').getByRole('button',{name:button,exact:true});
          if(await control.count()) await control.first().click();
        }
        if(after) await page.locator(after).first().waitFor({state:'visible',timeout:20000});
        if(name==='tasks') await page.locator('.tasks-toolbar').scrollIntoViewIfNeeded();
        if(name==='cockpit'||name==='dark-mode') { const summary=page.locator('.focus-planning > summary'); if(await summary.count()) await summary.click(); }
        if(name==='notebook') await page.getByText('Project approach',{exact:true}).first().waitFor({timeout:20000});
        if(name==='materials') await page.getByText('Design brief.md',{exact:false}).first().waitFor({timeout:20000});
        if(name==='ai-resources') await page.getByText('Weekly review',{exact:false}).first().waitFor({timeout:20000});
        await page.evaluate(()=>document.fonts.ready);
        await page.waitForTimeout(500);
        const overflow=await page.evaluate(()=>document.documentElement.scrollWidth-document.documentElement.clientWidth);
        assert.ok(overflow<=4, name+' viewport overflow '+overflow);
        assert.deepEqual(errors,[],name+' page errors');
        assert.deepEqual(denied,[],name+' external requests');
        await page.screenshot({path:path.join(output,name+'.png'),animations:'disabled',caret:'hide'});
        console.log('Captured '+name);
      } finally { await context.close(); }
    }
    for(const view of views) await capture(...view);
    await capture('dark-mode','/app/?view=overview','.cockpit-overview',null,null,{colorScheme:'dark'});
    await capture('tablet','/app/?view=overview','.cockpit-overview',null,null,{viewport:{width:820,height:1100}});
    await capture('phone','/app/?view=overview','.cockpit-overview',null,null,{viewport:{width:390,height:844},isMobile:true,hasTouch:true});
  } finally { await browser.close(); }
})().catch(err=>{console.error(err);process.exitCode=1;});
