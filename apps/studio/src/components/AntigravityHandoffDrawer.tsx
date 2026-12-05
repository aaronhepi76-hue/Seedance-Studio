import React, { useEffect, useRef, useState } from 'react';
import type { AssetRecord, MediaJob, MediaKind } from '@seedance/core';
import { studioApi } from '../api/client';

export interface AntigravityHandoffDrawerProps {
  projectId: string;
  activeJob?: MediaJob | null;
  onIngested: (asset: AssetRecord, job?: MediaJob) => void;
  onClose?: () => void;
}

export const AntigravityHandoffDrawer: React.FC<AntigravityHandoffDrawerProps> = ({
  projectId,
  activeJob,
  onIngested,
  onClose,
}) => {
  const [kind, setKind] = useState<MediaKind>(activeJob?.kind ?? 'image');
  const [shotId, setShotId] = useState<string>(activeJob?.shotId ?? '');
  const [jobId, setJobId] = useState<string>(activeJob?.jobId ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!activeJob) return;
    setJobId(activeJob.jobId);
    setKind(activeJob.kind);
    setShotId(activeJob.shotId ?? '');
    setError(null);
  }, [activeJob?.jobId, activeJob?.kind, activeJob?.shotId]);

  const handoff = activeJob?.handoff;

  const handleCopyPayload = async () => {
    if (!handoff) return;
    const text = JSON.stringify(handoff, null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleIngest = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!file) {
      setError('Select an image, video, or audio file to ingest.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await studioApi.ingestAssetFile({
        file,
        filename: file.name,
        projectId,
        shotId: shotId.trim() || undefined,
        jobId: jobId.trim() || undefined,
        kind,
      });
      onIngested(res.asset, res.job);
      setFile(null);
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Asset ingest failed');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card stack-sm" role="region" aria-label="Antigravity Native Handoff and Ingest">
      <div className="section-header" style={{ marginBottom: 4 }}>
        <div>
          <h3>Antigravity Native Media Handoff &amp; Asset Ingest</h3>
          <div className="muted" style={{ fontSize: 12 }}>
            Invoke Antigravity&apos;s built-in image/video/audio generation tools and upload the
            output straight into your managed project assets.
          </div>
        </div>
        {onClose && (
          <button type="button" className="btn btn-sm" onClick={onClose}>
            Close
          </button>
        )}
      </div>

      {handoff && (
        <div className="card-subtle stack-sm">
          <div className="toolbar" style={{ justifyContent: 'space-between' }}>
            <span className="badge badge-cyan">Native Tool: {handoff.toolName}</span>
            <button type="button" className="btn btn-sm" onClick={handleCopyPayload}>
              {copied ? 'Copied JSON' : 'Copy Handoff JSON'}
            </button>
          </div>
          <pre>{JSON.stringify(handoff, null, 2)}</pre>
        </div>
      )}

      <form className="stack-sm" onSubmit={handleIngest}>
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Media Kind</span>
            <select
              aria-label="Ingest media kind"
              value={kind}
              onChange={(e) => setKind(e.target.value as MediaKind)}
            >
              <option value="image">Image</option>
              <option value="video">Video</option>
              <option value="audio">Audio</option>
            </select>
          </label>

          <label className="field">
            <span className="field-label">Handoff Job ID (optional)</span>
            <input
              type="text"
              placeholder="job_..."
              value={jobId}
              onChange={(e) => setJobId(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">Shot ID (optional)</span>
            <input
              type="text"
              placeholder="shot_..."
              value={shotId}
              onChange={(e) => setShotId(e.target.value)}
            />
          </label>
        </div>

        <label className="field">
          <span className="field-label">Select Generated Media File</span>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*,video/*,audio/*"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </label>

        {error && (
          <div className="alert alert-error" role="alert">
            {error}
          </div>
        )}

        <div className="toolbar">
          <button type="submit" className="btn btn-cyan" disabled={busy}>
            {busy ? 'Ingesting…' : 'Ingest Asset to Studio'}
          </button>
        </div>
      </form>
    </div>
  );
};
