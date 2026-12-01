import { L } from '../lib/labels';
import type { Route } from '../lib/router';
import { AppLink } from './AppLink';

/** Lightweight navigation glyphs: dashboard and layered knowledge. */
export function GlassNavigationIcon({ kind }: { kind: 'cockpit' | 'ai' }) {
  return <svg className="glass-navigation-icon" data-glass-icon={kind} aria-hidden="true" focusable="false" viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.65" strokeLinecap="round" strokeLinejoin="round">
    {kind==='cockpit'?<>
      <rect x="3" y="3" width="8" height="8" rx="1.7" fill="currentColor" fillOpacity=".08"/>
      <rect x="14" y="3" width="7" height="8" rx="1.7"/>
      <rect x="3" y="14" width="8" height="7" rx="1.7"/>
      <rect x="14" y="14" width="7" height="7" rx="1.7" fill="currentColor" fillOpacity=".14"/>
    </>:<>
      <path d="M12 3 21 8 12 13 3 8Z" fill="currentColor" fillOpacity=".08"/>
      <path d="M3 12l9 5 9-5M3 16l9 5 9-5"/>
    </>}
  </svg>;
}

/** Option 01: Cockpit is the only primary left navigation entry. */
export function TopEntries({ route }: { route: Route }) {
  const active = route.name === 'cockpit' || route.name === 'my-tasks';
  return <nav className="entries entries-top" aria-label={L.entriesPrimaryLabel}>
    <ul><li>
      <AppLink to="/" className={'entry cockpit-glass-entry'+(active?' is-active':'')} aria-current={active?'page':undefined} title={L.entryCockpit}>
        <GlassNavigationIcon kind="cockpit"/>
        <span>{L.entryCockpit}</span>
      </AppLink>
    </li></ul>
  </nav>;
}

/** Global utility stays accessible even with the left navigator collapsed. */
export function AIResourceEntry({ route }: { route: Route }) {
  const active=route.name==='resources';
  return <AppLink to="/resources" className={'ai-resource-entry'+(active?' is-active':'')} aria-current={active?'page':undefined} aria-label="AI Resource Hub" title="AI Resource Hub · Skills, Prompts, MCP, Agents">
    <GlassNavigationIcon kind="ai"/>
    <span className="ai-resource-entry-label">AI Resource Hub</span>
  </AppLink>;
}
