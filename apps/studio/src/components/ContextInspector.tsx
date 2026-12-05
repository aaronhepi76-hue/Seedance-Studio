import React, { useEffect, useMemo, useState } from 'react';
import {
  resolveEffectiveProfile,
  type AssetRecord,
  type AudioMode,
  type CameraAngle,
  type CameraMovement,
  type ScreenplayProject,
  type SeedanceTaskMode,
  type Shot,
  type ShotSize,
  type TimelineClip,
} from '@seedance/core';
import { studioApi } from '../api/client';

export interface ContextInspectorProps {
  project: ScreenplayProject | null;
  selectedShot: Shot | null;
  selectedClip: TimelineClip | null;
  selectedAsset: AssetRecord | null;
  onProjectUpdated: (project: ScreenplayProject) => void;
  onTimelineEdited: () => Promise<void> | void;
}

export const ContextInspector: React.FC<ContextInspectorProps> = ({
  project,
  selectedShot,
  selectedClip,
  selectedAsset,
  onProjectUpdated,
  onTimelineEdited,
}) => {
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const activeProfile = useMemo(() => {
    try {
      return resolveEffectiveProfile(project?.targetModelProfile ?? 'seedance-2.5');
    } catch {
      return resolveEffectiveProfile('seedance-2.5');
    }
  }, [project?.targetModelProfile]);
  const supportsDraftMode = activeProfile.supportsDraftMode;

  // Shot edit state
  const [shotDuration, setShotDuration] = useState(5);
  const [shotSize, setShotSize] = useState<ShotSize>('MS');
  const [cameraAngle, setCameraAngle] = useState<CameraAngle>('eye_level');
  const [cameraMovement, setCameraMovement] = useState<CameraMovement>('static');
  const [lensSpec, setLensSpec] = useState('35mm f/2.8');
  const [taskMode, setTaskMode] = useState<SeedanceTaskMode>('t2v');
  const [draftMode, setDraftMode] = useState(false);
  const [returnLastFrame, setReturnLastFrame] = useState(false);

  // Clip edit state
  const [clipStart, setClipStart] = useState(0);
  const [clipDuration, setClipDuration] = useState(4);
  const [clipSpeed, setClipSpeed] = useState(1);

  // Project global style state
  const [aspectRatio, setAspectRatio] = useState<ScreenplayProject['globalStyle']['aspectRatio']>('16:9');
  const [resolution, setResolution] = useState<ScreenplayProject['globalStyle']['resolution']>('1080p');
  const [audioMode, setAudioMode] = useState<AudioMode>('native_full');
  const [colorGrade, setColorGrade] = useState('');
  const [lensPackage, setLensPackage] = useState('');

  useEffect(() => {
    if (selectedShot) {
      setShotDuration(selectedShot.durationSec);
      setShotSize(selectedShot.shotSize);
      setCameraAngle(selectedShot.cameraAngle);
      setCameraMovement(selectedShot.cameraMovement);
      setLensSpec(selectedShot.lensSpec);
      setTaskMode(selectedShot.seedanceTaskMode);
      setDraftMode(supportsDraftMode ? Boolean(selectedShot.draftMode) : false);
      setReturnLastFrame(Boolean(selectedShot.continuity?.returnLastFrame));
    }
  }, [
    selectedShot?.shotId,
    selectedShot?.durationSec,
    selectedShot?.shotSize,
    selectedShot?.cameraAngle,
    selectedShot?.cameraMovement,
    selectedShot?.lensSpec,
    selectedShot?.seedanceTaskMode,
    selectedShot?.draftMode,
    selectedShot?.continuity?.returnLastFrame,
    supportsDraftMode,
  ]);

  useEffect(() => {
    if (selectedClip) {
      setClipStart(selectedClip.startSec);
      setClipDuration(selectedClip.durationSec);
      setClipSpeed(selectedClip.speed);
    }
  }, [selectedClip?.id, selectedClip?.startSec, selectedClip?.durationSec, selectedClip?.speed]);

  useEffect(() => {
    if (project?.globalStyle) {
      setAspectRatio(project.globalStyle.aspectRatio);
      setResolution(project.globalStyle.resolution);
      setAudioMode(project.globalStyle.audioMode);
      setColorGrade(project.globalStyle.colorGrade);
      setLensPackage(project.globalStyle.lensPackage);
    }
  }, [project?.id, project?.revision]);

  if (!project) {
    return (
      <div style={{ padding: 14 }} className="muted">
        Select or create a project to inspect properties.
      </div>
    );
  }

  const saveShotChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedShot) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const effectiveDraftMode = supportsDraftMode ? draftMode : false;
      const updatedShots = project.shots.map((s) =>
        s.shotId === selectedShot.shotId
          ? {
              ...s,
              durationSec: Math.max(4, Math.min(30, Math.round(shotDuration))),
              shotSize,
              cameraAngle,
              cameraMovement,
              lensSpec,
              seedanceTaskMode: taskMode,
              draftMode: effectiveDraftMode,
              draftTaskId: effectiveDraftMode ? s.draftTaskId : undefined,
              apiPayload: undefined,
              continuity: {
                ...s.continuity,
                returnLastFrame,
              },
            }
          : s
      );
      const res = await studioApi.patchProject(project.id, { shots: updatedShots });
      onProjectUpdated(res.project);
      setNotice(`Saved shot ${selectedShot.shotCode}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save shot');
    } finally {
      setSaving(false);
    }
  };

  const saveClipChanges = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedClip) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await studioApi.editTimeline(project.id, {
        op: 'trim_clip',
        clipId: selectedClip.id,
        startSec: Math.max(0, clipStart),
        durationSec: Math.max(0.25, clipDuration),
      });
      if (clipSpeed !== selectedClip.speed) {
        await studioApi.editTimeline(project.id, {
          op: 'set_speed',
          clipId: selectedClip.id,
          speed: Math.max(0.25, Math.min(4, clipSpeed)),
        });
      }
      await onTimelineEdited();
      setNotice(`Updated clip "${selectedClip.label}".`);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update clip');
    } finally {
      setSaving(false);
    }
  };

  const saveGlobalStyle = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.patchProject(project.id, {
        globalStyle: {
          ...project.globalStyle,
          aspectRatio,
          resolution,
          audioMode,
          colorGrade,
          lensPackage,
        },
      });
      onProjectUpdated(res.project);
      setNotice('Saved Global Style.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save Global Style');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      style={{ padding: 12, overflowY: 'auto', flex: '1 1 auto' }}
      className="stack-md"
      aria-label="Contextual Inspector"
    >
      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {selectedShot && (
        <form className="card-subtle stack-sm" onSubmit={saveShotChanges}>
          <div className="toolbar" style={{ justifyContent: 'space-between' }}>
            <h3>Shot {selectedShot.shotCode}</h3>
            <span className="badge badge-cyan">{selectedShot.coverageRole}</span>
          </div>
          <div className="muted" style={{ fontSize: 12 }}>
            {selectedShot.description}
          </div>

          <div className="form-grid">
            <label className="field">
              <span className="field-label">Duration (s)</span>
              <input
                type="number"
                min={4}
                max={30}
                value={shotDuration}
                onChange={(e) => setShotDuration(Number(e.target.value))}
              />
            </label>
            <label className="field">
              <span className="field-label">Shot Size</span>
              <select
                value={shotSize}
                onChange={(e) => setShotSize(e.target.value as ShotSize)}
              >
                {(['EWS', 'WS', 'MWS', 'MS', 'MCU', 'CU', 'ECU'] as const).map((sz) => (
                  <option key={sz} value={sz}>
                    {sz}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Camera Angle</span>
              <select
                value={cameraAngle}
                onChange={(e) => setCameraAngle(e.target.value as CameraAngle)}
              >
                {(
                  [
                    'eye_level',
                    'low_angle',
                    'high_angle',
                    'dutch',
                    'birds_eye',
                    'worms_eye',
                    'ots',
                    'pov',
                  ] as const
                ).map((a) => (
                  <option key={a} value={a}>
                    {a}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">Movement</span>
              <select
                value={cameraMovement}
                onChange={(e) => setCameraMovement(e.target.value as CameraMovement)}
              >
                {(
                  [
                    'static',
                    'slow_push_in',
                    'pull_out',
                    'pan_left',
                    'pan_right',
                    'tracking_lateral',
                    'dolly_follow',
                    'orbit',
                    'handheld',
                    'rack_focus',
                  ] as const
                ).map((m) => (
                  <option key={m} value={m}>
                    {m}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="field">
            <span className="field-label">Lens Spec</span>
            <input
              type="text"
              value={lensSpec}
              onChange={(e) => setLensSpec(e.target.value)}
            />
          </label>

          <label className="field">
            <span className="field-label">Seedance Task Mode</span>
            <select
              value={taskMode}
              onChange={(e) => setTaskMode(e.target.value as SeedanceTaskMode)}
            >
              <option value="t2v">t2v</option>
              <option value="first_frame_i2v">first_frame_i2v</option>
              <option value="first_last_frame_i2v">first_last_frame_i2v</option>
              <option value="omni_r2v">omni_r2v</option>
              <option value="edit_video">edit_video</option>
              <option value="edit_audio">edit_audio</option>
              <option value="extend_forward">extend_forward</option>
              <option value="extend_backward">extend_backward</option>
              <option value="seamless_transition">seamless_transition</option>
              <option value="white_model_render">white_model_render</option>
              <option value="green_screen_render">green_screen_render</option>
            </select>
          </label>

          <label className="toolbar">
            <input
              type="checkbox"
              checked={supportsDraftMode && draftMode}
              disabled={!supportsDraftMode}
              onChange={(e) => setDraftMode(e.target.checked)}
            />
            <span>
              Seedance 2.5 Draft Mode (480p preview)
              {!supportsDraftMode ? ' (2.5 Standard only)' : ''}
            </span>
          </label>

          <label className="toolbar">
            <input
              type="checkbox"
              checked={returnLastFrame}
              onChange={(e) => setReturnLastFrame(e.target.checked)}
            />
            <span>Chain via return_last_frame</span>
          </label>

          <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
            {saving ? 'Saving…' : 'Save Shot Properties'}
          </button>
        </form>
      )}

      {selectedClip && (
        <form className="card-subtle stack-sm" onSubmit={saveClipChanges}>
          <h3>Clip: {selectedClip.label}</h3>
          <div className="form-grid">
            <label className="field">
              <span className="field-label">Start (s)</span>
              <input
                type="number"
                step="0.25"
                min={0}
                value={clipStart}
                onChange={(e) => setClipStart(Number(e.target.value))}
              />
            </label>
            <label className="field">
              <span className="field-label">Duration (s)</span>
              <input
                type="number"
                step="0.25"
                min={0.25}
                value={clipDuration}
                onChange={(e) => setClipDuration(Number(e.target.value))}
              />
            </label>
            <label className="field">
              <span className="field-label">Speed (0.25x–4x)</span>
              <input
                type="number"
                step="0.25"
                min={0.25}
                max={4}
                value={clipSpeed}
                onChange={(e) => setClipSpeed(Number(e.target.value))}
              />
            </label>
          </div>
          <button type="submit" className="btn btn-cyan btn-sm" disabled={saving}>
            {saving ? 'Updating…' : 'Update Clip'}
          </button>
        </form>
      )}

      {selectedAsset && (
        <div className="card-subtle stack-sm">
          <h3>Asset Inspector</h3>
          <div className="mono" style={{ fontSize: 12 }}>
            {selectedAsset.filename}
          </div>
          <div className="pill-row">
            <span className="badge">{selectedAsset.kind}</span>
            <span className="badge">{selectedAsset.mimeType}</span>
            <span className="badge">
              {(selectedAsset.fileSizeBytes / 1024).toFixed(1)} KB
            </span>
          </div>
        </div>
      )}

      <form className="card-subtle stack-sm" onSubmit={saveGlobalStyle}>
        <h3>Project Global Style</h3>
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Aspect Ratio</span>
            <select
              value={aspectRatio}
              onChange={(e) =>
                setAspectRatio(e.target.value as ScreenplayProject['globalStyle']['aspectRatio'])
              }
            >
              {(['16:9', '9:16', '21:9', '4:3', '3:4', '1:1'] as const).map((ar) => (
                <option key={ar} value={ar}>
                  {ar}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Resolution</span>
            <select
              value={resolution}
              onChange={(e) =>
                setResolution(e.target.value as ScreenplayProject['globalStyle']['resolution'])
              }
            >
              <option value="480p">480p</option>
              <option value="720p">720p</option>
              <option value="1080p">1080p</option>
              <option value="4k">4k</option>
            </select>
          </label>
        </div>

        <label className="field">
          <span className="field-label">Audio Routing Mode</span>
          <select
            value={audioMode}
            onChange={(e) => setAudioMode(e.target.value as AudioMode)}
          >
            <option value="native_full">Seedance Native Full</option>
            <option value="native_dialogue_sfx_no_bgm">Native DX/SFX (No BGM for DAW)</option>
            <option value="silent_for_daw">Silent Video (Full DAW Mix)</option>
          </select>
        </label>

        <label className="field">
          <span className="field-label">Color Grade</span>
          <input
            type="text"
            value={colorGrade}
            onChange={(e) => setColorGrade(e.target.value)}
          />
        </label>

        <label className="field">
          <span className="field-label">Lens Package</span>
          <input
            type="text"
            value={lensPackage}
            onChange={(e) => setLensPackage(e.target.value)}
          />
        </label>

        <button type="submit" className="btn btn-sm" disabled={saving}>
          Save Global Style
        </button>
      </form>
    </div>
  );
};
