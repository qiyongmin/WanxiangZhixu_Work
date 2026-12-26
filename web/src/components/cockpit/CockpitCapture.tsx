// V3.12: capture from the Cockpit without opening a project first.
import { useMemo, useState } from 'react';
import { get } from '../../lib/api';
import { treeTargets } from '../../lib/capture';
import { useQuery } from '../../lib/queryCache';
import { readJson, validateStringArray, writeJson } from '../../lib/storage';
import type { TreeView } from '../../lib/types';
import { PageComposer } from '../node/PageParts';

const RECENT_KEY = 'cockpit-capture-recent';
const MAX_RECENT = 5;

/** Recently used targets first, then every project (L1) with its workstreams (L2). */
export function CockpitPageCapture() {
  const tree = useQuery<TreeView>('tree', (signal) => get<TreeView>('tree', {}, { signal }));
  const targets = useMemo(() => treeTargets(tree.data, 2), [tree.data]);
  const [recent, setRecent] = useState<string[]>(() => readJson(RECENT_KEY, validateStringArray, []));
  const known = new Set(targets.map((t) => t.id));
  const recentTargets = recent.filter((id) => known.has(id)).map((id) => targets.find((t) => t.id === id)!);
  const [chosen, setChosen] = useState<string>('');
  const targetId = known.has(chosen) ? chosen : recentTargets[0]?.id ?? targets[0]?.id ?? '';
  const target = targets.find((t) => t.id === targetId);
  const remember = (id: string) => {
    const next = [id, ...recent.filter((x) => x !== id)].slice(0, MAX_RECENT);
    setRecent(next);
    writeJson(RECENT_KEY, next);
  };
  if (!target) return null;
  const picker = <label className="cockpit-capture-target">
    <span>To</span>
    <select aria-label="Capture to" value={targetId} onChange={(event) => setChosen(event.target.value)}>
      {recentTargets.length ? <optgroup label="Recent">
        {recentTargets.map((t) => <option key={'r' + t.id} value={t.id}>{t.node.title}</option>)}
      </optgroup> : null}
      <optgroup label="All projects">
        {targets.map((t) => <option key={t.id} value={t.id}>{t.label}</option>)}
      </optgroup>
    </select>
  </label>;
  return <div className="cockpit-capture">
    <PageComposer targetId={targetId} targetLabel={target.node.title} anyProject
      leading={picker} onSaved={remember}
      placeholder="Capture anything… / for task, event, page · #name picks the place"/>
  </div>;
}
