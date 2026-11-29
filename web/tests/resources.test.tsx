import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act } from 'react';
import { ResourcesHub } from '../src/components/resources/ResourcesHub';
import { cleanup, click, flush, render } from './helpers';

const reply = (data: unknown) => Promise.resolve({
  ok: true, json: async () => ({ ok: true, data }),
} as Response);
let privateResources: Array<Record<string, unknown>> = [];
let projectSkills: Array<Record<string, unknown>> = [];
const fetchMock = vi.fn((url: string, options?: RequestInit) => {
  if (options?.method === 'POST') {
    const body = JSON.parse(String(options.body)) as Record<string, unknown>;
    if (body.action === 'review') {
      privateResources = privateResources.map(row => row.latestVersionId === body.versionId
        ? { ...row, latestReviewState: 'approved' } : row);
      return reply({ review_state: 'approved' });
    }
    if (body.action === 'project-skill-save') return reply({saved:true,sha256:'b'.repeat(64)});
    if (body.action === 'create-draft') {
      const type = body.type;
      return reply({ id: 'd'.repeat(32),type,name:body.name,
        description:body.description,category:body.category, draft:{ revision:1,files:body.files },
        versions:[] });
    }
  }
  if (url.includes('view=skill-studio-catalog')) return reply(Object.fromEntries([
    ...projectSkills.map(p=>['project:'+p.id,{skill_id:'project:'+p.id,origin:'mine',comments:'',revision:0,updated:''}]),
    ...privateResources.filter(p=>p.type==='skill').map(p=>[p.id,{skill_id:p.id,origin:'external',sourceOwner:p.tags instanceof Array&&p.tags.includes('mattpocock')?'mattpocock':undefined,comments:'',revision:0,updated:''}])
  ]));
  if (url.includes('view=useful-links')) return reply([]);
  if (url.includes('view=project-skill-workspace')) return reply({
    id:'work.example',name:'local-workflow',description:'Local',activeHash:'a'.repeat(64),
    files:{'SKILL.md':'# Local Skill Instructions'},directories:[],draft:null,versions:[],conflict:false,
  });
  if (url.includes('view=project-skill-detail')) return reply({
    id:'work.example',name:'local-workflow',description:'Local',status:'active',
    files:[{path:'SKILL.md',sha256:'a'.repeat(64),size:70}],editable:true,localOnly:true,
  });
  if (url.includes('view=project-skill-file')) return reply({
    id:'work.example',path:'SKILL.md',sha256:'a'.repeat(64),content:'# Local Skill Instructions',
  });
  if (url.includes('view=project-skills')) return reply({
    skills: projectSkills,localOnly:true,metadataOnly:true,
  });
  if (url.includes('view=list')) return reply(privateResources);
  if (url.includes('view=deployments')) return reply([]);
  if (url.includes('view=activity')) return reply([]);
  return reply(null);
});

beforeEach(() => {
  privateResources = [];projectSkills = [];fetchMock.mockClear();vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('AI Resources Hub', () => {
  it('keeps four primary type tabs and Discover action, while Activities belong to Agent Access', async () => {
    const c = render(<ResourcesHub tab="skills" />);
    expect(c.querySelector('#resources-title')?.textContent).toBe('AI Resources.');
    expect(Array.from(c.querySelectorAll('.resources-tab')).map(x => x.textContent))
      .toEqual(['Skills','Prompts','MCP','Agents']);
    const actions = Array.from(c.querySelectorAll('.resources-top-actions button'))
      .map(x => x.getAttribute('aria-label')||x.textContent?.trim());
    expect(actions).toContain('Discover');
    expect(actions).not.toContain('Activity');
    await flush();
    expect(c.textContent).toContain('Your Skills library is ready');
    expect(c.textContent).not.toContain('Legacy Common Skills');
  });
  it('shows editable local Project Skills without copying source files', async () => {
    projectSkills = [
      {id:'work.work-hub',name:'work-hub',description:'Generic Work Hub',
        status:'active',layer:'local',source:'project-registry'},
      {id:'work.private-example',name:'private-workflow',description:'Private initiative',
        status:'active',layer:'local',source:'project-registry'},
    ];
    const c=render(<ResourcesHub tab="skills" />);
    await flush();
    expect(c.textContent).toContain('private-workflow');
    expect(c.textContent).toContain('work-hub');
    expect(c.textContent).toContain('Local only');
    expect(c.querySelectorAll('.skill-delete-icon')).toHaveLength(2);
    expect(c.textContent).toContain('Skills stay local');
    expect(c.querySelectorAll('.resources-project-card')).toHaveLength(2);
  });
  it('opens Project Skill content as a draft workspace and requires explicit Apply', async () => {
    projectSkills=[{id:'work.example',name:'local-workflow',description:'Local',
      status:'active',layer:'local',source:'project-registry'}];
    const c=render(<ResourcesHub tab="skills" />);
    await flush();
    click(c.querySelector<HTMLButtonElement>('.resources-project-card .resources-card-title')!);
    await flush();
    expect(c.querySelector('.resources-project-editor')).not.toBeNull();
    const textarea=c.querySelector<HTMLTextAreaElement>('textarea[aria-label="Edit SKILL.md"]');
    expect(textarea?.value).toBe('# Local Skill Instructions');
    expect(c.textContent).toContain('Save draft');
    expect(c.textContent).toContain('Apply Changes');
    expect(c.textContent).toContain('Autosave writes a private draft');
    expect(fetchMock.mock.calls.some(([url])=>url.includes('view=project-skill-workspace'))).toBe(true);
    expect(fetchMock.mock.calls.some(([url])=>url.includes('view=project-skill-file'))).toBe(false);
  });
  it('collapses external author groups, supports category grouping, and keeps delete separate from opening', async () => {
    privateResources=[
      {id:'a'.repeat(32),name:'code-review',type:'skill',category:'Engineering',description:'Review code',
        visibility:'private',tags:['mattpocock'],updated:'2026-11-18T00:00:00Z',
        revision:1,hasDraft:false,latestReviewState:'pending',latestVersionId:'c'.repeat(32),latestVersionRisk:'low'},
      {id:'b'.repeat(32),name:'software-factory',type:'skill',category:'Experimental / In Progress',
        description:'Experimental',visibility:'private',tags:['mattpocock'],
        updated:'2026-11-18T00:00:00Z',revision:1,hasDraft:true,latestReviewState:null},
    ];
    const c=render(<ResourcesHub tab="skills" />);
    await flush();
    const external=c.querySelector('.skill-origin-section.is-external .skill-section-toggle')!;
    expect(external.getAttribute('aria-expanded')).toBe('false');
    expect(c.querySelectorAll('.skill-glass-card')).toHaveLength(0);
    click(external);
    expect(c.querySelector('.skill-group-toggle')?.textContent).toContain('mattpocock');
    expect(c.querySelector('.skill-group-toggle')?.getAttribute('aria-expanded')).toBe('false');
    click(c.querySelector('.skill-group-toggle')!);
    expect(c.querySelectorAll('.skill-glass-card')).toHaveLength(2);
    expect(c.querySelector('[aria-label="Delete code-review"]')?.textContent).toBe('');
    expect(c.querySelector('.skill-glass-card .resources-card-title')?.getAttribute('href')).toContain('a'.repeat(32));
    expect(c.querySelector('.resources-inline-approve')).toBeNull();
    const select=c.querySelector<HTMLSelectElement>('[aria-label="Group external skills by"]')!;
    act(()=>{select.value='category';select.dispatchEvent(new Event('change',{bubbles:true}));});
    expect(Array.from(c.querySelectorAll('.skill-group-toggle')).map(x=>x.textContent)).toEqual(expect.arrayContaining([expect.stringContaining('Engineering'),expect.stringContaining('Experimental / In Progress')]));
    expect(c.querySelectorAll('.skill-glass-card')).toHaveLength(0);
    const search=c.querySelector<HTMLInputElement>('[aria-label="Search resources"]')!;
    act(()=>{Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!.call(search,'code-review');search.dispatchEvent(new Event('input',{bubbles:true}));});
    expect(c.querySelectorAll('.skill-glass-card')).toHaveLength(1);
    expect(c.querySelector('.skill-glass-card')?.textContent).toContain('Needs approval');
  });
  it('provides MCP-specific configuration fields, not an executable connection', async () => {
    const c=render(<ResourcesHub tab="mcp" />);
    await flush();
    expect(c.textContent).toContain('MCP Connection Library');
    expect(c.textContent).toContain('No mcp servers');
    const add=Array.from(c.querySelectorAll('button')).find(x=>x.textContent?.includes('New MCP'))!;
    click(add);
    expect(c.querySelector<HTMLInputElement>('input[aria-label="MCP name"]')).not.toBeNull();
    expect(c.querySelector<HTMLInputElement>('input[aria-label="MCP secret references"]')).not.toBeNull();
    expect(c.textContent).toContain('not secret values');
    expect(c.textContent).toContain('Never paste actual API keys');
  });
  it('provides Agents as definitions without executing agents', async () => {
    const c=render(<ResourcesHub tab="agents" />);
    await flush();
    expect(c.textContent).toContain('Agent Definition Library');
    const add=Array.from(c.querySelectorAll('button')).find(x=>x.textContent?.includes('New Agent'))!;
    click(add);
    expect(c.querySelector('textarea[aria-label="Agent instructions"]')).not.toBeNull();
    expect(c.textContent).toContain('not runtime permission grants');
  });
  it('preserves legacy Studio and Discover capabilities', async () => {
    const c=render(<ResourcesHub tab="studio" />);
    expect(c.textContent).toContain('Make something reusable');
    const choice=c.querySelector<HTMLSelectElement>('select')!;
    expect(Array.from(choice.options).map(x=>x.value)).toEqual(['skill','mcp','agent']);
    await flush();
    cleanup();
    const discovered=render(<ResourcesHub tab="discover" />);
    expect(discovered.textContent).toContain('Imported content is untrusted and never executed');
    await flush();
  });
});
