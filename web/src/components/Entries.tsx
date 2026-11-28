import { L } from '../lib/labels';
import type { Route } from '../lib/router';
import { AppLink } from './AppLink';
import { Icon, type IconName } from './icons';

interface EntryProps {
  to: string;
  active: boolean;
  label: string;
  icon: IconName;
}

function Entry({ to, active, label, icon }: EntryProps) {
  return (
    <li>
      <AppLink to={to} className={active ? 'entry is-active' : 'entry'} aria-current={active ? 'page' : undefined}>
        <Icon name={icon} />
        <span>{label}</span>
      </AppLink>
    </li>
  );
}

/** Cockpit remains the primary navigation destination. */
export function TopEntries({ route }: { route: Route }) {
  return (
    <nav className="entries entries-top" aria-label={L.entriesPrimaryLabel}>
      <ul>
        <Entry to="/" active={route.name === 'cockpit' || route.name === 'my-tasks'} label={L.entryCockpit} icon="cockpit" />
        <Entry to="/resources" active={route.name === "resources"} label="AI Resources" icon="blocks" />
      </ul>
    </nav>
  );
}

