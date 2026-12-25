import { useEffect, useState } from 'react';
import { describeError } from '../../lib/errors';
import { fetchDetail } from '../../lib/phase4';
import { formatSize } from '../../lib/preview';
import type { HubDetail } from '../../lib/types';
import { Icon } from '../icons';

const when = (at: number | null) => at ? new Date(at * 1000).toLocaleString() : 'Date unavailable';

/** Read-only version browser. File content changes only in the Work library directory.
 * Never upload/restore/prune/lock/pin a document from the web UI. */
export function FileVersionTools({ fileId, pinnedRevision, openInitially = false, onCopyRevision }: {
  fileId: string;
  materialId?: string;
  pinnedRevision?: number | null;
  openInitially?: boolean;
  onCopyRevision?: (revision:number)=>void;
}) {
  const [expanded, setExpanded] = useState(openInitially);
  const [detail, setDetail] = useState<HubDetail | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  useEffect(() => {
    if (!expanded) return undefined;
    const controller = new AbortController();
    setProblem(null);
    fetchDetail(fileId, controller.signal).then(setDetail).catch((error: unknown) => {
      if (error instanceof DOMException && error.name === 'AbortError') return;
      setProblem(describeError(error));
    });
    return () => controller.abort();
  }, [fileId, expanded]);

  return <section className="file-version-tools" aria-label="Read-only version history">
    {!openInitially ? <button type="button" className="btn file-history-toggle"
      aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
      <Icon name="history" size={15}/> {expanded ? 'Hide version history' : 'Version history'}
    </button> : null}
    {expanded ? <div className="file-version-history">
      {problem ? <p role="alert" className="error-text">History unavailable: {problem}</p> : null}
      {detail ? <>
        <div className="file-version-current">
          <strong>{detail.displayName ?? detail.name} · {detail.businessVersion ?? 'Current'}</strong>
          <span className="muted">Current revision {detail.revision} · {formatSize(detail.size)} · Read-only</span>
          {pinnedRevision != null ? <span className="muted">This material is pinned to revision {pinnedRevision}</span> : null}
          {onCopyRevision?<button type="button" className="btn" onClick={()=>onCopyRevision(detail.revision)}>Pin & Copy R{detail.revision}</button>:null}
        </div>
        <div className="file-version-list">
          {detail.versions.length ? detail.versions.map((v) => <div key={v.revision} className="file-version-row">
            <div><strong>Revision {v.revision}</strong><span className="muted">{when(v.at)} · {formatSize(v.size)} · {v.source}{v.locked ? ' · Protected' : ''}</span></div>
            <a className="btn" download href={`/api/file-hub/file?id=${encodeURIComponent(fileId)}&revision=${v.revision}&mode=download`}>
              <Icon name="download" size={15}/> Download this revision
            </a>
            {onCopyRevision?<button className="btn" type="button" onClick={()=>onCopyRevision(v.revision)}>Pin & Copy R{v.revision}</button>:null}
          </div>) : <p className="muted">No earlier versions. Editing the original in its storage folder records a new revision.</p>}
        </div>
      </> : !problem ? <p role="status" className="muted">Loading version history…</p> : null}
    </div> : null}
  </section>;
}
