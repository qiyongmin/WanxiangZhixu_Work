import { useState } from 'react';
import { postBinary } from '../../lib/api';
import { describeError } from '../../lib/errors';
import { Icon } from '../icons';

/** Opens on the trusted Windows host, not on the remote browser's device. */
export function OpenNativeFile({ fileId, name, expectedRevision }: { fileId: string; name: string; expectedRevision?: number }) {
  const [busy, setBusy] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const open = async () => {
    if (busy) return;
    setBusy(true); setErrorText(null);
    try {
      await postBinary('/api/file-hub/open-native',
        new Blob([JSON.stringify({ fileId, ...(expectedRevision===undefined?{}:{expectedRevision}) })], { type: 'application/json' }),
        'application/json');
      // No persistent success popover: the button's hover tooltip already explains the action.
    } catch (error) {
      setErrorText(`Could not open the file on the Windows host: ${describeError(error)}. You can download the original instead.`);
    } finally {
      setBusy(false);
    }
  };
  return <span className="file-open-location">
    <button type="button" className="material-icon-btn material-native-open" disabled={busy}
      title={`Open with the default Windows app: ${name} (on the Windows PC running KB_Work)`}
      aria-label={`Open in Windows: ${name}`} onClick={() => void open()}>
      <Icon name="open" size={16}/><span>Open in Windows</span>
    </button>
    {errorText ? <span className="file-open-status" role="alert">
      <span>{errorText}</span>
      <button type="button" className="file-open-status-close" aria-label="Dismiss file open error"
        title="Dismiss" onClick={() => setErrorText(null)}>×</button>
    </span> : null}
  </span>;
}
