import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  framesToTimecode,
  secondsToFrames,
  type ScreenplayProject,
  type TimelineClip,
  type TimelineProject,
  type TimelineTrack,
  type TransitionType,
} from '@seedance/core';
import { studioApi, type TimelineRenderResponse } from '../api/client';

export interface VideoEditorViewProps {
  project: ScreenplayProject;
  selectedClipId: string | null;
  onSelectClip: (clipId: string | null) => void;
  onTimelineMutated: () => Promise<void> | void;
}

const TRACK_COLORS: Record<TimelineTrack['kind'], string> = {
  video: 'rgba(34, 211, 238, 0.25)',
  dialogue: 'rgba(245, 158, 11, 0.25)',
  sfx: 'rgba(52, 211, 153, 0.25)',
  ambience: 'rgba(56, 189, 248, 0.22)',
  music: 'rgba(167, 139, 250, 0.25)',
  master_mix: 'rgba(251, 113, 133, 0.28)',
  subtitle: 'rgba(250, 204, 21, 0.24)',
  overlay: 'rgba(244, 114, 182, 0.24)',
};

export const VideoEditorView: React.FC<VideoEditorViewProps> = ({
  project,
  selectedClipId,
  onSelectClip,
  onTimelineMutated,
}) => {
  const [timeline, setTimeline] = useState<TimelineProject | null>(project.timeline ?? null);
  const [canUndo, setCanUndo] = useState(false);
  const [canRedo, setCanRedo] = useState(false);
  const [playheadSec, setPlayheadSec] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [pxPerSec, setPxPerSec] = useState(32);
  const [addAssetId, setAddAssetId] = useState(project.assets[0]?.assetId ?? '');
  const [addTrackId, setAddTrackId] = useState('v1');
  const [speedValue, setSpeedValue] = useState(1);
  const [transitionType, setTransitionType] = useState<TransitionType>('crossfade');
  const [showOverlayForm, setShowOverlayForm] = useState(false);
  const [overlayText, setOverlayText] = useState('SCENE 1 — NEON RAIN');
  const [overlayStyle, setOverlayStyle] = useState<'title' | 'lower_third' | 'subtitle' | 'caption'>('lower_third');
  const [renderResult, setRenderResult] = useState<TimelineRenderResponse | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);

  const loadTimeline = async () => {
    try {
      const res = await studioApi.getTimeline(project.id);
      setTimeline(res.timeline);
      setCanUndo(res.canUndo);
      setCanRedo(res.canRedo);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load timeline');
    }
  };

  useEffect(() => {
    void loadTimeline();
  }, [project.id, project.revision]);

  useEffect(() => {
    if (!addAssetId && project.assets[0]) {
      setAddAssetId(project.assets[0].assetId);
    }
  }, [project.assets, addAssetId]);

  const totalDurationSec = useMemo(() => {
    if (!timeline) return 10;
    const maxEnd = timeline.tracks.reduce(
      (trackMax, t) =>
        Math.max(
          trackMax,
          t.clips.reduce((cMax, c) => Math.max(cMax, c.startSec + c.durationSec), 0)
        ),
      0
    );
    return Math.max(10, Math.ceil(maxEnd + 2));
  }, [timeline]);

  // Transport playhead loop
  useEffect(() => {
    if (!isPlaying) return;
    let lastTs = performance.now();
    let raf = 0;
    const tick = (ts: number) => {
      const dt = (ts - lastTs) / 1000;
      lastTs = ts;
      setPlayheadSec((prev) => {
        const next = prev + dt;
        if (next >= totalDurationSec) {
          setIsPlaying(false);
          return 0;
        }
        return next;
      });
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [isPlaying, totalDurationSec]);

  const allClips = useMemo(
    () => (timeline?.tracks ?? []).flatMap((t) => t.clips),
    [timeline]
  );

  const selectedClip: TimelineClip | null =
    allClips.find((c) => c.id === selectedClipId) ?? allClips[0] ?? null;

  useEffect(() => {
    if (selectedClip) {
      setSpeedValue(selectedClip.speed);
    }
  }, [selectedClip?.id, selectedClip?.speed]);

  const activeVideoClip = useMemo(() => {
    const vTrack = timeline?.tracks.find((t) => t.kind === 'video' && !t.muted);
    if (!vTrack) return null;
    return (
      vTrack.clips.find(
        (c) => playheadSec >= c.startSec && playheadSec < c.startSec + c.durationSec
      ) ?? null
    );
  }, [timeline, playheadSec]);

  const activeVideoAsset = useMemo(() => {
    if (!activeVideoClip?.assetId) return null;
    return project.assets.find((a) => a.assetId === activeVideoClip.assetId) ?? null;
  }, [activeVideoClip, project.assets]);

  const activeOverlays = useMemo(() => {
    if (!timeline) return [];
    return timeline.tracks
      .filter((t) => (t.kind === 'subtitle' || t.kind === 'overlay') && !t.muted)
      .flatMap((t) => t.clips)
      .filter(
        (c) =>
          c.overlay &&
          playheadSec >= c.startSec &&
          playheadSec < c.startSec + c.durationSec
      );
  }, [timeline, playheadSec]);

  const runEdit = async (
    label: string,
    body: Parameters<typeof studioApi.editTimeline>[1]
  ) => {
    setBusy(label);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.editTimeline(project.id, body);
      setTimeline(res.timeline);
      setCanUndo(res.canUndo);
      setCanRedo(res.canRedo);
      setNotice(`Applied ${res.appliedOperation}.`);
      await onTimelineMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Timeline edit "${label}" failed`);
    } finally {
      setBusy(null);
    }
  };

  const handleAddClip = async () => {
    const asset = project.assets.find((a) => a.assetId === addAssetId);
    const track = timeline?.tracks.find((t) => t.id === addTrackId) ?? timeline?.tracks[0];
    if (!track) return;
    const nextStart = track.clips.reduce(
      (acc, c) => Math.max(acc, c.startSec + c.durationSec),
      0
    );
    await runEdit('add_clip', {
      operation: 'add_clip',
      trackId: track.id,
      payload: {
        label: asset?.filename ?? `Clip ${track.clips.length + 1}`,
        assetId: asset?.assetId,
        startSec: nextStart,
        durationSec: Math.max(1, asset?.durationSec ?? 4),
      },
    });
  };

  const handleTrimClip = async () => {
    if (!selectedClip) return;
    const nextDur = Math.max(0.5, Number((selectedClip.durationSec - 0.5).toFixed(2)));
    await runEdit('trim_clip', {
      op: 'trim_clip',
      clipId: selectedClip.id,
      durationSec: nextDur,
    });
  };

  const handleSplitClip = async () => {
    if (!selectedClip) return;
    const splitAt =
      playheadSec > selectedClip.startSec + 0.2 &&
      playheadSec < selectedClip.startSec + selectedClip.durationSec - 0.2
        ? playheadSec
        : selectedClip.startSec + selectedClip.durationSec / 2;
    await runEdit('split_clip', {
      op: 'split_clip',
      clipId: selectedClip.id,
      splitAtSec: Number(splitAt.toFixed(2)),
    });
  };

  const handleAddOverlay = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!overlayText.trim()) return;
    const subTrack =
      timeline?.tracks.find((t) => t.kind === 'subtitle' || t.kind === 'overlay') ??
      timeline?.tracks[0];
    if (!subTrack) return;
    await runEdit('add_overlay', {
      op: 'add_overlay',
      trackId: subTrack.id,
      startSec: Number(playheadSec.toFixed(2)),
      durationSec: 3,
      overlay: {
        style: overlayStyle,
        text: overlayText.trim(),
        position: overlayStyle === 'title' ? 'center' : 'bottom',
      },
    });
    setShowOverlayForm(false);
  };

  const handleRenderOrExport = async (
    format: 'mp4' | 'otio' | 'fcpxml' | 'edl' | 'srt'
  ) => {
    setBusy(`render-${format}`);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.renderTimeline(project.id, {
        format,
        resolution: '720p',
        fps: 24,
        preset: 'ultrafast',
      });
      setRenderResult(res);
      setNotice(
        res.status === 'completed'
          ? `Rendered ${res.filename} (${(res.fileSizeBytes / 1024).toFixed(1)} KB).`
          : `FFmpeg unavailable — generated render script ${res.filename}.`
      );
      await onTimelineMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Export ${format} failed`);
    } finally {
      setBusy(null);
    }
  };

  const fps = timeline?.fps ?? 24;
  const currentTc = framesToTimecode(secondsToFrames(playheadSec, fps), fps);
  const laneWidthPx = Math.max(460, Math.round(totalDurationSec * pxPerSec));

  return (
    <section className="stack-md" aria-label="Video Editor workspace">
      <div className="section-header">
        <div>
          <h2>Non-Linear Video Editor (NLE)</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Multi-track non-destructive timeline with FFmpeg H.264/AAC MP4 rendering and
            industry-standard OTIO, FCPXML, EDL, and SRT interchange exports.
          </div>
        </div>
        <div className="pill-row">
          <span className="badge badge-cyan mono">{currentTc}</span>
          <span className="badge">{fps} fps</span>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {/* Preview Monitor & Transport */}
      <div className="card stack-sm">
        <div className="nle-monitor">
          {activeVideoAsset?.kind === 'video' ? (
            <video
              ref={videoRef}
              src={activeVideoAsset.url}
              controls
              className="nle-monitor-media"
            />
          ) : activeVideoAsset?.kind === 'image' ? (
            <img
              src={activeVideoAsset.url}
              alt={activeVideoAsset.filename}
              className="nle-monitor-media"
            />
          ) : (
            <div className="stack-sm" style={{ textAlign: 'center', padding: 16 }}>
              <div className="badge badge-amber" style={{ alignSelf: 'center' }}>
                {activeVideoClip ? activeVideoClip.label : 'Timeline Monitor Slate'}
              </div>
              <div className="muted mono" style={{ fontSize: 12 }}>
                {currentTc} · {timeline?.width ?? 1920}×{timeline?.height ?? 1080} @ {fps}fps
              </div>
            </div>
          )}

          {activeOverlays.length > 0 && (
            <div className="nle-overlay-layer">
              {activeOverlays.map((ov) => (
                <div key={ov.id} className="nle-overlay-pill">
                  <strong>{ov.overlay?.text}</strong>
                  {ov.overlay?.subtext && (
                    <div className="muted" style={{ fontSize: 11 }}>
                      {ov.overlay.subtext}
                    </div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="toolbar">
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setIsPlaying((p) => !p)}
          >
            {isPlaying ? 'Pause' : 'Play'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setIsPlaying(false);
              setPlayheadSec(0);
            }}
          >
            Stop
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setPlayheadSec((t) => Math.max(0, t - 1 / fps))}
          >
            -1f
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setPlayheadSec((t) => Math.min(totalDurationSec, t + 1 / fps))}
          >
            +1f
          </button>
          <input
            type="range"
            aria-label="Playhead position"
            min={0}
            max={totalDurationSec}
            step={0.05}
            value={playheadSec}
            onChange={(e) => setPlayheadSec(Number(e.target.value))}
            style={{ flex: '1 1 120px' }}
          />
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setPxPerSec((z) => Math.max(16, z - 8))}
          >
            Zoom -
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setPxPerSec((z) => Math.min(80, z + 8))}
          >
            Zoom +
          </button>
        </div>
      </div>

      {/* NLE Edit Operations Toolbar */}
      <div className="card stack-sm">
        <div className="toolbar">
          <button
            type="button"
            className="btn btn-cyan btn-sm"
            disabled={busy !== null}
            onClick={() =>
              void runEdit('auto_assemble', { op: 'auto_assemble_from_shots' })
            }
          >
            Auto-Assemble Shots
          </button>

          <select
            aria-label="Asset to add"
            value={addAssetId}
            onChange={(e) => setAddAssetId(e.target.value)}
            style={{ width: 'auto', maxWidth: 180 }}
          >
            <option value="">Placeholder Clip</option>
            {project.assets.map((a) => (
              <option key={a.assetId} value={a.assetId}>
                {a.filename}
              </option>
            ))}
          </select>

          <select
            aria-label="Destination track"
            value={addTrackId}
            onChange={(e) => setAddTrackId(e.target.value)}
            style={{ width: 'auto', maxWidth: 130 }}
          >
            {(timeline?.tracks ?? []).map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>

          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handleAddClip()}
          >
            + Add Clip
          </button>

          <button
            type="button"
            className="btn btn-sm"
            disabled={!selectedClip || busy !== null}
            onClick={() => void handleTrimClip()}
          >
            Trim -0.5s
          </button>

          <button
            type="button"
            className="btn btn-sm"
            disabled={!selectedClip || busy !== null}
            onClick={() => void handleSplitClip()}
          >
            Split
          </button>

          <select
            aria-label="Clip speed"
            value={speedValue}
            disabled={!selectedClip || busy !== null}
            onChange={(e) => {
              const spd = Number(e.target.value);
              setSpeedValue(spd);
              if (selectedClip) {
                void runEdit('set_speed', {
                  op: 'set_speed',
                  clipId: selectedClip.id,
                  speed: spd,
                });
              }
            }}
            style={{ width: 'auto' }}
          >
            {[0.25, 0.5, 1, 1.5, 2, 4].map((s) => (
              <option key={s} value={s}>
                Speed {s}x
              </option>
            ))}
          </select>

          <select
            aria-label="Clip transition"
            value={transitionType}
            disabled={!selectedClip || busy !== null}
            onChange={(e) => {
              const tr = e.target.value as TransitionType;
              setTransitionType(tr);
              if (selectedClip) {
                void runEdit('set_transition', {
                  op: 'set_transition',
                  clipId: selectedClip.id,
                  edge: 'in',
                  transition: { type: tr, durationSec: tr === 'cut' ? 0 : 0.5 },
                });
              }
            }}
            style={{ width: 'auto' }}
          >
            <option value="cut">Cut</option>
            <option value="crossfade">Crossfade</option>
            <option value="fade_to_black">Fade to Black</option>
            <option value="wipe_left">Wipe Left</option>
            <option value="wipe_right">Wipe Right</option>
          </select>

          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowOverlayForm((v) => !v)}
          >
            Text Overlay
          </button>

          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={!selectedClip || busy !== null}
            onClick={() =>
              selectedClip &&
              void runEdit('delete_clip', { op: 'delete_clip', clipId: selectedClip.id })
            }
          >
            Delete Clip
          </button>

          <button
            type="button"
            className="btn btn-sm"
            disabled={!canUndo || busy !== null}
            onClick={() => void runEdit('undo', { operation: 'undo' })}
          >
            Undo
          </button>

          <button
            type="button"
            className="btn btn-sm"
            disabled={!canRedo || busy !== null}
            onClick={() => void runEdit('redo', { operation: 'redo' })}
          >
            Redo
          </button>
        </div>

        {showOverlayForm && (
          <form className="card-subtle form-grid" onSubmit={handleAddOverlay}>
            <label className="field">
              <span className="field-label">Overlay Style</span>
              <select
                value={overlayStyle}
                onChange={(e) =>
                  setOverlayStyle(
                    e.target.value as 'title' | 'lower_third' | 'subtitle' | 'caption'
                  )
                }
              >
                <option value="title">Title</option>
                <option value="lower_third">Lower Third</option>
                <option value="subtitle">Subtitle</option>
                <option value="caption">Caption</option>
              </select>
            </label>
            <label className="field">
              <span className="field-label">Overlay Text</span>
              <input
                type="text"
                value={overlayText}
                onChange={(e) => setOverlayText(e.target.value)}
              />
            </label>
            <div className="toolbar" style={{ alignItems: 'flex-end' }}>
              <button type="submit" className="btn btn-primary btn-sm">
                Insert Overlay
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Multi-Track Timeline Lanes */}
      <div className="card stack-sm">
        <h3>Timeline Tracks ({timeline?.tracks.length ?? 0})</h3>
        <div className="timeline-scroll">
          {(timeline?.tracks ?? []).map((track) => (
            <div key={track.id} className="timeline-track-row">
              <div className="timeline-track-header">
                <div className="truncate" style={{ fontWeight: 600, fontSize: 12 }}>
                  {track.name}
                </div>
                <div className="toolbar" style={{ gap: 4 }}>
                  <button
                    type="button"
                    className={`btn btn-sm timeline-track-btn ${track.muted ? 'btn-danger' : ''}`}
                    aria-label={`Mute ${track.name}`}
                    onClick={() =>
                      void runEdit('mute_track', {
                        op: 'update_track',
                        trackId: track.id,
                        patch: { muted: !track.muted },
                      })
                    }
                  >
                    M
                  </button>
                  <button
                    type="button"
                    className={`btn btn-sm timeline-track-btn ${track.solo ? 'btn-active' : ''}`}
                    aria-label={`Solo ${track.name}`}
                    onClick={() =>
                      void runEdit('solo_track', {
                        op: 'update_track',
                        trackId: track.id,
                        patch: { solo: !track.solo },
                      })
                    }
                  >
                    S
                  </button>
                </div>
              </div>

              <div
                className="timeline-track-lane"
                style={{ width: laneWidthPx, minWidth: laneWidthPx }}
              >
                <div
                  className="timeline-playhead"
                  style={{ left: `${playheadSec * pxPerSec}px` }}
                />
                {track.clips.map((clip) => (
                  <button
                    key={clip.id}
                    type="button"
                    className="timeline-clip-btn"
                    aria-pressed={clip.id === selectedClip?.id}
                    style={{
                      left: `${clip.startSec * pxPerSec}px`,
                      width: `${Math.max(48, clip.durationSec * pxPerSec)}px`,
                      background: TRACK_COLORS[track.kind] ?? 'rgba(34,211,238,0.2)',
                    }}
                    onClick={() => {
                      onSelectClip(clip.id);
                      setPlayheadSec(clip.startSec);
                    }}
                  >
                    <span className="truncate">
                      {clip.label} ({clip.durationSec.toFixed(1)}s
                      {clip.speed !== 1 ? ` · ${clip.speed}x` : ''})
                    </span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Render MP4 & NLE Interchange Exports */}
      <div className="card stack-sm">
        <h3>Render &amp; NLE Interchange Export</h3>
        <div className="toolbar">
          <button
            type="button"
            className="btn btn-primary"
            disabled={busy !== null}
            onClick={() => void handleRenderOrExport('mp4')}
          >
            {busy === 'render-mp4' ? 'Rendering MP4…' : 'Render MP4'}
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handleRenderOrExport('otio')}
          >
            Export .otio
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handleRenderOrExport('fcpxml')}
          >
            Export .fcpxml
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handleRenderOrExport('edl')}
          >
            Export .edl
          </button>
          <button
            type="button"
            className="btn btn-sm"
            disabled={busy !== null}
            onClick={() => void handleRenderOrExport('srt')}
          >
            Export .srt
          </button>
        </div>

        {renderResult && (
          <div className="card-subtle stack-sm">
            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <strong className="mono">{renderResult.filename}</strong>
              <div className="pill-row">
                <span
                  className={`badge ${
                    renderResult.status === 'completed' ? 'badge-emerald' : 'badge-amber'
                  }`}
                >
                  {renderResult.status}
                </span>
                {renderResult.probe?.width && (
                  <span className="badge">
                    {renderResult.probe.width}×{renderResult.probe.height}
                  </span>
                )}
                {(renderResult.downloadUrl || renderResult.renderScriptUrl) && (
                  <a
                    href={renderResult.downloadUrl ?? renderResult.renderScriptUrl}
                    download={renderResult.filename}
                    className="btn btn-sm btn-cyan"
                  >
                    Download Output
                  </a>
                )}
              </div>
            </div>

            {renderResult.status === 'completed' &&
              renderResult.format === 'mp4' &&
              renderResult.outputUrl && (
                <video
                  controls
                  preload="metadata"
                  src={renderResult.outputUrl}
                  style={{ maxHeight: 240, width: '100%', borderRadius: 6 }}
                />
              )}

            {renderResult.content && (
              <details>
                <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                  Preview {renderResult.format.toUpperCase()} Output
                </summary>
                <pre style={{ marginTop: 6 }}>{renderResult.content.slice(0, 4000)}</pre>
              </details>
            )}
          </div>
        )}
      </div>
    </section>
  );
};
