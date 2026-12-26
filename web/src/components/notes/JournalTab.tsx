import { get } from '../../lib/api';
import { useQuery } from '../../lib/queryCache';
import { nodePath, useAppPath } from '../../lib/router';
import type { NodeDTO } from '../../lib/types';
import { AppLink } from '../AppLink';
import { JournalWorkspace } from './JournalWorkspace';

/** Journal tab (V3.11): the project timeline next to Notes and Materials, same data as before. */
export function JournalTab({ node }: { node: NodeDTO }) {
  const path = useAppPath();
  const onJournal = (path.split('?')[0] ?? '').endsWith('/journal');
  const params = new URLSearchParams(onJournal ? path.split('?')[1] ?? '' : '');
  const v36 = useQuery<{ ready: boolean }>('notebook-v36-status', (signal) => get('notebook-v36-status', {}, { signal }));
  if (v36.status === 'error') return <p role="alert" className="notebook-error">The Journal could not be loaded.</p>;
  if (!v36.data) return <p className="muted" role="status">Loading…</p>;
  if (!v36.data.ready) {
    return <p className="muted">This notebook has not been upgraded yet. The Journal is still inside{' '}
      <AppLink to={nodePath(node.id, 'notes') + '?view=timeline'}>Notes</AppLink>.</p>;
  }
  return <section className="journal-tab notebook-v3 notebook-quiet" aria-label={node.title + ' · Journal'}>
    <JournalWorkspace key={node.id} node={node} params={params}/>
  </section>;
}
