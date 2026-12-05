import React, { useEffect, useState } from 'react';
import type {
  AssetRecord,
  AudioSubtype,
  MediaJob,
  MediaKind,
  MediaProviderInfo,
  ScreenplayProject,
} from '@seedance/core';
import { studioApi } from '../api/client';
import { AntigravityHandoffDrawer } from '../components/AntigravityHandoffDrawer';

export function pickCompatibleProviderId(
  nextKind: MediaKind,
  currentProviderId: string,
  catalog: readonly MediaProviderInfo[]
): string {
  if (catalog.length === 0) {
    return currentProviderId || 'local-deterministic';
  }
  const compatible = catalog.filter((p) => p.supportedKinds.includes(nextKind));
  if (compatible.some((p) => p.id === currentProviderId)) {
    return currentProviderId;
  }
  const firstReady = compatible.find((p) => p.ready);
  if (firstReady) {
    return firstReady.id;
  }
  if (compatible.some((p) => p.id === 'local-deterministic')) {
    return 'local-deterministic';
  }
  return compatible[0]?.id ?? 'local-deterministic';
}

export interface MediaLabViewProps {
  project: ScreenplayProject;
  prefillPrompt?: string;
  prefillShotId?: string;
  onSelectAsset: (asset: AssetRecord) => void;
  onProjectMutated: () => Promise<void> | void;
  onAddedToTimeline: () => void;
}

export const MediaLabView: React.FC<MediaLabViewProps> = ({
  project,
  prefillPrompt,
  prefillShotId,
  onSelectAsset,
  onProjectMutated,
  onAddedToTimeline,
}) => {
  const [providers, setProviders] = useState<MediaProviderInfo[]>([]);
  const [kind, setKind] = useState<MediaKind>('image');
  const [providerId, setProviderId] = useState<string>('local-deterministic');
  const [modelId, setModelId] = useState<string>('');
  const [shotId, setShotId] = useState<string>(prefillShotId ?? '');
  const [durationSec, setDurationSec] = useState<number>(4);
  const [audioSubtype, setAudioSubtype] = useState<AudioSubtype>('sfx');
  const [generateAudio, setGenerateAudio] = useState<boolean>(true);
  const [fallbackToLocal, setFallbackToLocal] = useState<boolean>(true);
  const [prompt, setPrompt] = useState<string>(
    prefillPrompt ||
      'Rain-slicked cyberpunk noodle shop at midnight, cyan neon reflections, 35mm anamorphic cinema frame'
  );
  const [jobs, setJobs] = useState<MediaJob[]>([]);
  const [handoffOpen, setHandoffOpen] = useState<boolean>(false);
  const [activeHandoffJob, setActiveHandoffJob] = useState<MediaJob | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (prefillPrompt) setPrompt(prefillPrompt);
    if (prefillShotId) setShotId(prefillShotId);
  }, [prefillPrompt, prefillShotId]);

  useEffect(() => {
    studioApi
      .listMediaProviders()
      .then((res) => setProviders(res.providers))
      .catch(() => undefined);
  }, []);

  const handleKindChange = (nextKind: MediaKind) => {
    setKind(nextKind);
    setProviderId((prev) => pickCompatibleProviderId(nextKind, prev, providers));
  };

  useEffect(() => {
    if (providers.length === 0) return;
    const nextId = pickCompatibleProviderId(kind, providerId, providers);
    if (nextId !== providerId) {
      setProviderId(nextId);
    }
  }, [kind, providerId, providers]);

  // Poll queued / in_progress jobs
  useEffect(() => {
    const pending = jobs.filter(
      (j) => j.status === 'queued' || j.status === 'in_progress'
    );
    if (pending.length === 0) return;

    const timer = setInterval(() => {
      pending.forEach((job) => {
        studioApi
          .getMediaJob(job.jobId)
          .then((updated) => {
            setJobs((prev) =>
              prev.map((item) => (item.jobId === updated.jobId ? updated : item))
            );
            if (updated.status === 'completed') {
              void onProjectMutated();
            } else if (updated.status === 'awaiting_handoff') {
              setActiveHandoffJob(updated);
              setHandoffOpen(true);
            }
          })
          .catch(() => undefined);
      });
    }, 1400);

    return () => clearInterval(timer);
  }, [jobs, onProjectMutated]);

  const handleGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim()) {
      setError('Enter a generation prompt.');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const job = await studioApi.generateMedia(project.id, {
        kind,
        providerId,
        modelId: modelId.trim() || undefined,
        shotId: shotId || undefined,
        prompt: prompt.trim(),
        aspectRatio: project.globalStyle?.aspectRatio ?? '16:9',
        resolution: project.globalStyle?.resolution ?? '720p',
        durationSec: kind === 'image' ? undefined : durationSec,
        fps: 24,
        generateAudio: kind === 'video' ? generateAudio : undefined,
        audioSubtype: kind === 'audio' ? audioSubtype : undefined,
        fallbackToLocal,
      });
      setJobs((prev) => [job, ...prev]);
      if (job.status === 'awaiting_handoff') {
        setActiveHandoffJob(job);
        setHandoffOpen(true);
        setNotice(`Antigravity native handoff ready for tool "${job.handoff?.toolName ?? 'native'}".`);
      } else if (job.status === 'completed') {
        await onProjectMutated();
        setNotice(`Generated ${job.kind} asset via ${job.providerId}.`);
      } else {
        setNotice(`Submitted job ${job.jobId} (${job.status}).`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Media generation failed');
    } finally {
      setBusy(false);
    }
  };

  const handleAddToTimeline = async (asset: AssetRecord) => {
    setError(null);
    try {
      const targetTrackId =
        asset.kind === 'audio' ? 'a_sfx' : 'v1';
      const existingTrack = project.timeline?.tracks.find((t) => t.id === targetTrackId);
      const nextStart =
        existingTrack?.clips.reduce(
          (acc, c) => Math.max(acc, c.startSec + c.durationSec),
          0
        ) ?? 0;

      await studioApi.editTimeline(project.id, {
        operation: 'add_clip',
        trackId: targetTrackId,
        payload: {
          label: asset.filename,
          assetId: asset.assetId,
          shotId: asset.shotId,
          startSec: nextStart,
          durationSec: Math.max(1, asset.durationSec ?? 4),
        },
      });
      await onProjectMutated();
      setNotice(`Added "${asset.filename}" to timeline track ${targetTrackId}.`);
      onAddedToTimeline();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to add asset to timeline');
    }
  };

  const compatibleProviders = providers.filter((p) => p.supportedKinds.includes(kind));

  return (
    <section className="stack-md" aria-label="Media Lab workspace">
      <div className="section-header">
        <div>
          <h2>Media Lab &amp; Asset Gallery</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Generate images, videos, and 48kHz audio stems with Antigravity native tools, external
            providers (Seedance Ark, Fal, Runway, Kling, Google GenAI, ElevenLabs), or zero-key
            local deterministic synthesis.
          </div>
        </div>
        <button
          type="button"
          className="btn btn-cyan btn-sm"
          onClick={() => setHandoffOpen((v) => !v)}
        >
          {handoffOpen ? 'Hide Handoff / Ingest' : 'Antigravity Handoff & Ingest'}
        </button>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {handoffOpen && (
        <AntigravityHandoffDrawer
          projectId={project.id}
          activeJob={activeHandoffJob}
          onIngested={(asset, updatedJob) => {
            if (updatedJob) {
              setJobs((prev) =>
                prev.map((j) => (j.jobId === updatedJob.jobId ? updatedJob : j))
              );
            }
            setNotice(`Ingested "${asset.filename}" into project assets.`);
            void onProjectMutated();
          }}
          onClose={() => setHandoffOpen(false)}
        />
      )}

      {/* Provider Catalog */}
      <div className="card stack-sm">
        <h3>Media Provider Catalog ({providers.length})</h3>
        <div className="pill-row">
          {providers.map((p) => (
            <button
              key={p.id}
              type="button"
              className={`btn btn-sm ${providerId === p.id ? 'btn-active' : ''}`}
              onClick={() => {
                setProviderId(p.id);
                if (!p.supportedKinds.includes(kind) && p.supportedKinds[0]) {
                  setKind(p.supportedKinds[0]);
                }
              }}
              title={p.reason || p.displayName}
            >
              <span>{p.displayName}</span>
              <span className={`badge ${p.ready ? 'badge-emerald' : 'badge-amber'}`}>
                {p.ready ? 'Ready' : 'Key/Bridge'}
              </span>
            </button>
          ))}
        </div>
      </div>

      {/* Generation Controls */}
      <form className="card stack-sm" onSubmit={handleGenerate}>
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="btn-group" role="group" aria-label="Media kind">
            {(['image', 'video', 'audio'] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`btn btn-sm ${kind === k ? 'btn-active' : ''}`}
                aria-pressed={kind === k}
                onClick={() => handleKindChange(k)}
              >
                {k === 'image' ? 'Image' : k === 'video' ? 'Video' : 'Audio'}
              </button>
            ))}
          </div>

          <label className="toolbar" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={fallbackToLocal}
              onChange={(e) => setFallbackToLocal(e.target.checked)}
            />
            <span>Fallback to local synth if API key unset</span>
          </label>
        </div>

        <div className="form-grid">
          <label className="field">
            <span className="field-label">Provider</span>
            <select
              aria-label="Media provider"
              value={providerId}
              onChange={(e) => setProviderId(e.target.value)}
            >
              {(compatibleProviders.length > 0 ? compatibleProviders : providers).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName} ({p.ready ? 'Ready' : 'External'})
                </option>
              ))}
              {providers.length === 0 && (
                <option value="local-deterministic">Local Deterministic Engine</option>
              )}
            </select>
          </label>

          <label className="field">
            <span className="field-label">Attach to Shot (optional)</span>
            <select
              aria-label="Attach to shot"
              value={shotId}
              onChange={(e) => setShotId(e.target.value)}
            >
              <option value="">Unassigned</option>
              {project.shots.map((s) => (
                <option key={s.shotId} value={s.shotId}>
                  Shot {s.shotCode} ({s.durationSec}s)
                </option>
              ))}
            </select>
          </label>

          {kind !== 'image' && (
            <label className="field">
              <span className="field-label">Duration (s)</span>
              <input
                type="number"
                min={1}
                max={30}
                value={durationSec}
                onChange={(e) => setDurationSec(Number(e.target.value))}
              />
            </label>
          )}

          {kind === 'audio' && (
            <label className="field">
              <span className="field-label">Audio Stem Subtype</span>
              <select
                aria-label="Audio subtype"
                value={audioSubtype}
                onChange={(e) => setAudioSubtype(e.target.value as AudioSubtype)}
              >
                <option value="dialogue_tts">Dialogue / TTS</option>
                <option value="sfx">Sound Effects (SFX)</option>
                <option value="music">Music Score</option>
                <option value="ambience">Ambience / Room Tone</option>
              </select>
            </label>
          )}

          <label className="field">
            <span className="field-label">Model Override (optional)</span>
            <input
              type="text"
              placeholder="Default provider model"
              value={modelId}
              onChange={(e) => setModelId(e.target.value)}
            />
          </label>
        </div>

        {kind === 'video' && (
          <label className="toolbar" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={generateAudio}
              onChange={(e) => setGenerateAudio(e.target.checked)}
            />
            <span>Generate native stereo audio track</span>
          </label>
        )}

        <label className="field">
          <span className="field-label">Generation Prompt</span>
          <textarea
            aria-label="Media generation prompt"
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </label>

        <div className="toolbar">
          <button type="submit" className="btn btn-primary" disabled={busy}>
            {busy ? 'Generating…' : `Generate ${kind[0]!.toUpperCase() + kind.slice(1)}`}
          </button>
        </div>
      </form>

      {/* Recent Jobs */}
      {jobs.length > 0 && (
        <div className="card stack-sm">
          <h3>Recent Media Jobs ({jobs.length})</h3>
          <div className="stack-sm">
            {jobs.slice(0, 6).map((j) => (
              <div key={j.jobId} className="card-subtle toolbar" style={{ justifyContent: 'space-between' }}>
                <div>
                  <span className="mono" style={{ fontSize: 12 }}>
                    {j.jobId}
                  </span>{' '}
                  · {j.providerId} · {j.kind}
                </div>
                <span
                  className={`badge ${
                    j.status === 'completed'
                      ? 'badge-emerald'
                      : j.status === 'failed'
                        ? 'badge-rose'
                        : j.status === 'awaiting_handoff'
                          ? 'badge-cyan'
                          : 'badge-amber'
                  }`}
                >
                  {j.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Managed Asset Gallery */}
      <div className="card stack-sm">
        <h3>Project Asset Gallery ({project.assets.length})</h3>
        {project.assets.length === 0 ? (
          <div className="muted">
            No generated or ingested assets yet. Generate an image, video, or audio clip above.
          </div>
        ) : (
          <div className="asset-grid">
            {project.assets.map((asset) => (
              <div key={asset.assetId} className="card-subtle stack-sm">
                <div className="asset-preview-frame">
                  {asset.kind === 'image' && (
                    <img
                      src={asset.url}
                      alt={asset.filename}
                      loading="lazy"
                      style={{ maxHeight: 160, objectFit: 'contain' }}
                    />
                  )}
                  {asset.kind === 'video' && (
                    <video
                      controls
                      preload="metadata"
                      src={asset.url}
                      style={{ maxHeight: 160, width: '100%' }}
                    />
                  )}
                  {asset.kind === 'audio' && (
                    <div style={{ width: '100%', padding: 10 }}>
                      <audio controls preload="metadata" src={asset.url} />
                    </div>
                  )}
                </div>

                <div className="truncate mono" style={{ fontSize: 12 }} title={asset.filename}>
                  {asset.filename}
                </div>

                <div className="pill-row">
                  <span className="badge badge-cyan">{asset.kind}</span>
                  {asset.providerId && <span className="badge">{asset.providerId}</span>}
                  {asset.durationSec !== undefined && (
                    <span className="badge">{asset.durationSec.toFixed(1)}s</span>
                  )}
                </div>

                <div className="toolbar">
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => void handleAddToTimeline(asset)}
                  >
                    Add to Timeline
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => onSelectAsset(asset)}
                  >
                    Inspect
                  </button>
                  <a
                    href={asset.url}
                    download={asset.filename}
                    className="btn btn-sm"
                  >
                    Download
                  </a>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
};
