import React, { useEffect, useMemo, useState } from 'react';
import {
  listModelProfiles,
  resolveEffectiveProfile,
  type ScreenplayProject,
  type SeedanceTaskMode,
  type Shot,
  type SpottingStem,
} from '@seedance/core';
import {
  studioApi,
  type CompileShotResponse,
  type ValidateShotResponse,
} from '../api/client';
import { ContinuityFloorplanSvg } from '../components/ContinuityFloorplanSvg';
import { PromptHighlighter } from '../components/PromptHighlighter';

export const LOCKED_TASK_MODES: ReadonlySet<SeedanceTaskMode> = new Set<SeedanceTaskMode>([
  'first_frame_i2v',
  'first_last_frame_i2v',
  'edit_video',
  'edit_audio',
  'extend_forward',
  'extend_backward',
  'seamless_transition',
]);

export interface ShotListViewProps {
  project: ScreenplayProject;
  selectedShotId: string | null;
  onSelectShot: (shotId: string | null) => void;
  onProjectUpdated: (project: ScreenplayProject) => void;
  onSendShotToMediaLab: (shot: Shot, compiledPrompt: string) => void;
}

export const ShotListView: React.FC<ShotListViewProps> = ({
  project,
  selectedShotId,
  onSelectShot,
  onProjectUpdated,
  onSendShotToMediaLab,
}) => {
  const profiles = useMemo(() => listModelProfiles(), []);
  const activeProfile = useMemo(() => {
    try {
      return resolveEffectiveProfile(project.targetModelProfile);
    } catch {
      return resolveEffectiveProfile('seedance-2.5');
    }
  }, [project.targetModelProfile]);

  const [selectedSceneId, setSelectedSceneId] = useState<string>(
    project.scenes[0]?.sceneId ?? ''
  );
  const [whiteModelTagStyle, setWhiteModelTagStyle] = useState<'en' | 'zh'>('en');
  const [stemFilter, setStemFilter] = useState<'ALL' | SpottingStem>('ALL');
  const [compileByShot, setCompileByShot] = useState<Record<string, CompileShotResponse>>({});
  const [validateByShot, setValidateByShot] = useState<Record<string, ValidateShotResponse>>({});
  const [draftModeOverrides, setDraftModeOverrides] = useState<Record<string, boolean>>({});
  const [busyShotId, setBusyShotId] = useState<string | null>(null);
  const [generatingShots, setGeneratingShots] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setCompileByShot({});
    setValidateByShot({});
    setDraftModeOverrides({});
  }, [project.id]);

  const selectedShot =
    project.shots.find((s) => s.shotId === selectedShotId) ?? project.shots[0] ?? null;

  const isLockedMode = selectedShot
    ? LOCKED_TASK_MODES.has(selectedShot.seedanceTaskMode)
    : false;

  const effectiveDraftMode = selectedShot
    ? (draftModeOverrides[selectedShot.shotId] ?? Boolean(selectedShot.draftMode))
    : false;

  const activeScene =
    project.scenes.find((s) => s.sceneId === selectedSceneId) ?? project.scenes[0] ?? null;
  const activeSceneShots = activeScene
    ? project.shots.filter((s) => s.sceneId === activeScene.sceneId)
    : project.shots;
  const hasParsedScenes =
    (project.screenplayAst?.scenes?.length ?? 0) > 0 || project.scenes.length > 0;

  const handleGenerateShots = async () => {
    setGeneratingShots(true);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.generateShots(project.id, {
        targetModel: activeProfile.id,
        pacing: 'balanced',
        audioMode: project.globalStyle?.audioMode,
      });
      const fresh = await studioApi.getProject(project.id);
      onProjectUpdated(fresh.project);
      if (fresh.project.shots[0]) {
        onSelectShot(fresh.project.shots[0].shotId);
      }
      setNotice(
        `Generated ${res.shots.length} shot(s) across ${res.scenes.length} scene(s) for ${activeProfile.displayName}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate shot list');
    } finally {
      setGeneratingShots(false);
    }
  };

  const handleModelChange = async (profileId: string) => {
    setError(null);
    try {
      const nextProfile = resolveEffectiveProfile(profileId);
      const shouldClearDraft =
        !nextProfile.supportsDraftMode &&
        project.shots.some(
          (s) => Boolean(s.draftMode) || Boolean(s.draftTaskId) || Boolean(s.apiPayload?.draft)
        );
      const clearedShots = shouldClearDraft
        ? project.shots.map((s) => ({
            ...s,
            draftMode: false,
            draftTaskId: undefined,
            apiPayload: undefined,
          }))
        : undefined;

      const res = await studioApi.patchProject(project.id, {
        targetModelProfile: profileId,
        ...(clearedShots ? { shots: clearedShots } : {}),
      });
      setCompileByShot({});
      setValidateByShot({});
      setDraftModeOverrides({});
      onProjectUpdated(res.project);
      setNotice(
        shouldClearDraft
          ? `Switched target model profile to ${res.project.targetModelProfile} and cleared unsupported Draft Mode flags.`
          : `Switched target model profile to ${res.project.targetModelProfile}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to switch model profile');
    }
  };

  const handleToggleDraftMode = async (enabled: boolean) => {
    if (!selectedShot || !activeProfile.supportsDraftMode) return;
    const targetShotId = selectedShot.shotId;
    setError(null);
    setDraftModeOverrides((prev) => ({ ...prev, [targetShotId]: enabled }));
    try {
      const updated = project.shots.map((s) =>
        s.shotId === targetShotId
          ? {
              ...s,
              draftMode: enabled,
              draftTaskId: enabled ? s.draftTaskId : undefined,
              apiPayload: undefined,
            }
          : s
      );
      const res = await studioApi.patchProject(project.id, { shots: updated });
      setCompileByShot((prev) => {
        if (!(targetShotId in prev)) return prev;
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
      setValidateByShot((prev) => {
        if (!(targetShotId in prev)) return prev;
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
      onProjectUpdated(res.project);
      setDraftModeOverrides((prev) => {
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
    } catch (err) {
      setDraftModeOverrides((prev) => {
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
      setError(err instanceof Error ? err.message : 'Failed to toggle Draft Mode');
    }
  };

  const handleSetTaskMode = async (mode: SeedanceTaskMode) => {
    if (!selectedShot) return;
    const targetShotId = selectedShot.shotId;
    setError(null);
    try {
      const updated = project.shots.map((s) =>
        s.shotId === targetShotId
          ? { ...s, seedanceTaskMode: mode, apiPayload: undefined }
          : s
      );
      const res = await studioApi.patchProject(project.id, { shots: updated });
      setCompileByShot((prev) => {
        if (!(targetShotId in prev)) return prev;
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
      setValidateByShot((prev) => {
        if (!(targetShotId in prev)) return prev;
        const next = { ...prev };
        delete next[targetShotId];
        return next;
      });
      onProjectUpdated(res.project);
      setNotice(
        `Updated Shot ${selectedShot.shotCode} task mode to ${mode} (${
          LOCKED_TASK_MODES.has(mode) ? 'Locked · Adaptive ratio' : 'Unlocked · Explicit ratio'
        }).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update task mode');
    }
  };

  const handleCompileShot = async (shot: Shot) => {
    setBusyShotId(shot.shotId);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.compileShot(project.id, shot.shotId, {
        modelProfileId: activeProfile.id,
        audioMode: project.globalStyle?.audioMode,
        autoWorkaround: true,
        whiteModelTagStyle,
      });
      setCompileByShot((prev) => ({ ...prev, [shot.shotId]: res }));
      setValidateByShot((prev) => {
        if (!(shot.shotId in prev)) return prev;
        const next = { ...prev };
        delete next[shot.shotId];
        return next;
      });
      onSelectShot(shot.shotId);
      const refreshed = await studioApi.getProject(project.id);
      onProjectUpdated(refreshed.project);
      setNotice(
        `Compiled ${shot.shotCode} for ${res.modelProfileId} (${res.lintResult.errorCount} errors, ${res.lintResult.warningCount} warnings).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Prompt compilation failed');
    } finally {
      setBusyShotId(null);
    }
  };

  const handleValidateShot = async (shot: Shot, autoFix = false) => {
    setBusyShotId(shot.shotId);
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.validateShot(project.id, shot.shotId, {
        modelProfileId: activeProfile.id,
        audioMode: project.globalStyle?.audioMode,
        autoFix,
      });
      setValidateByShot((prev) => ({ ...prev, [shot.shotId]: res }));
      onSelectShot(shot.shotId);
      if (autoFix) {
        if (res.appliedRuleIds && res.appliedRuleIds.length > 0) {
          setCompileByShot((prev) => {
            if (!(shot.shotId in prev)) return prev;
            const next = { ...prev };
            delete next[shot.shotId];
            return next;
          });
        }
        const refreshed = await studioApi.getProject(project.id);
        onProjectUpdated(refreshed.project);
        setNotice(
          res.appliedRuleIds && res.appliedRuleIds.length > 0
            ? `Auto-Fixed ${shot.shotCode}: ${res.appliedRuleIds.join(', ')}`
            : `Validated ${shot.shotCode} (no auto-fix mutations required).`
        );
      } else {
        setNotice(
          `Pre-flight validation for ${shot.shotCode}: ${res.valid ? 'PASS' : `${res.errors.length} error(s)`}, ${res.warnings.length} warning(s).`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Shot validation failed');
    } finally {
      setBusyShotId(null);
    }
  };

  const activeCompile = selectedShot ? compileByShot[selectedShot.shotId] : undefined;
  const activeValidate = selectedShot ? validateByShot[selectedShot.shotId] : undefined;
  const activePrompt = activeCompile?.compiledPrompt || selectedShot?.compiledPrompt || '';

  const filteredCues = (project.spottingSheet ?? []).filter(
    (c) => stemFilter === 'ALL' || c.stem === stemFilter
  );

  return (
    <section className="stack-md" aria-label="Shot List and Seedance workspace">
      <div className="section-header">
        <div>
          <h2>Shot List &amp; Seedance 2.0 / 2.5 Compiler</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Switch between all 5 Seedance profiles, inspect 180° continuity floorplan, compile
            5-layer prompts, run pre-flight lint + auto-fix, and review 24fps SMPTE cues.
          </div>
        </div>
        <div className="pill-row">
          <span className="badge badge-cyan">{activeProfile.displayName}</span>
          <span className="badge">
            {activeProfile.durationSec.min}–{activeProfile.durationSec.max}s
          </span>
          <span className="badge">≤{activeProfile.maxReferences.total} refs</span>
          <span className="badge badge-amber">
            {activeProfile.family === '2.5'
              ? '[0-4s] + End state'
              : 'Shot 1..N'}
          </span>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {/* Model Profile & Seedance 2.5 Pro Controls */}
      <div className="card stack-sm">
        <div className="form-grid">
          <label className="field">
            <span className="field-label">Target Seedance Model Profile</span>
            <select
              aria-label="Target Seedance model profile"
              value={activeProfile.id}
              onChange={(e) => void handleModelChange(e.target.value)}
            >
              {profiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName} ({p.durationSec.min}–{p.durationSec.max}s, ≤
                  {p.maxReferences.total} refs)
                </option>
              ))}
            </select>
          </label>

          <label className="field">
            <span className="field-label">Selected Shot Task Mode</span>
            <select
              aria-label="Seedance task mode"
              value={selectedShot?.seedanceTaskMode ?? 't2v'}
              disabled={!selectedShot}
              onChange={(e) => void handleSetTaskMode(e.target.value as SeedanceTaskMode)}
            >
              <option value="t2v">Text-to-Video (t2v)</option>
              <option value="first_frame_i2v">First Frame I2V</option>
              <option value="first_last_frame_i2v">First + Last Frame I2V</option>
              <option value="omni_r2v">Omni Multimodal R2V</option>
              <option value="edit_video">2.5 Surgical Video Edit</option>
              <option value="edit_audio">2.5 Audio Edit</option>
              <option value="extend_forward">2.5 Extend Forward</option>
              <option value="extend_backward">2.5 Extend Backward</option>
              <option value="seamless_transition">2.5 Seamless Transition</option>
              <option value="white_model_render">2.5 3D White-Model (@WhiteModel / @白模)</option>
              <option value="green_screen_render">2.5 Green-Screen Physics</option>
            </select>
          </label>
        </div>

        <div className="toolbar">
          <div className="btn-group" role="group" aria-label="Locked vs Unlocked mode">
            <button
              type="button"
              className={`btn btn-sm ${isLockedMode ? 'btn-active' : ''}`}
              aria-pressed={isLockedMode}
              disabled={!selectedShot || !activeProfile.supportsLockedUnlockedModes}
              onClick={() => {
                if (!isLockedMode) {
                  void handleSetTaskMode('first_frame_i2v');
                }
              }}
            >
              Locked (Adaptive)
            </button>
            <button
              type="button"
              className={`btn btn-sm ${Boolean(selectedShot) && !isLockedMode ? 'btn-active' : ''}`}
              aria-pressed={Boolean(selectedShot) && !isLockedMode}
              disabled={!selectedShot || !activeProfile.supportsLockedUnlockedModes}
              onClick={() => {
                if (isLockedMode) {
                  void handleSetTaskMode('omni_r2v');
                }
              }}
            >
              Unlocked (Omni R2V)
            </button>
          </div>

          <label className="toolbar" style={{ fontSize: 12 }}>
            <input
              type="checkbox"
              checked={effectiveDraftMode}
              disabled={!selectedShot || !activeProfile.supportsDraftMode}
              onChange={(e) => void handleToggleDraftMode(e.target.checked)}
            />
            <span>
              Draft Mode 480p{' '}
              {!activeProfile.supportsDraftMode ? '(2.5 Standard only)' : '(Ready)'}
            </span>
          </label>

          {selectedShot?.seedanceTaskMode === 'white_model_render' && (
            <div className="btn-group" role="group" aria-label="White-model tag syntax">
              <button
                type="button"
                className={`btn btn-sm ${whiteModelTagStyle === 'en' ? 'btn-active' : ''}`}
                onClick={() => setWhiteModelTagStyle('en')}
              >
                @WhiteModel 1
              </button>
              <button
                type="button"
                className={`btn btn-sm ${whiteModelTagStyle === 'zh' ? 'btn-active' : ''}`}
                onClick={() => setWhiteModelTagStyle('zh')}
              >
                @白模 1
              </button>
            </div>
          )}
        </div>
      </div>

      {/* 180-degree Continuity Floorplan */}
      {activeScene && (
        <div className="card stack-sm">
          <div className="section-header" style={{ marginBottom: 4 }}>
            <h3>180° Continuity Floorplan</h3>
            {project.scenes.length > 1 && (
              <select
                aria-label="Floorplan scene"
                value={activeScene.sceneId}
                onChange={(e) => setSelectedSceneId(e.target.value)}
                style={{ width: 'auto', minWidth: 180 }}
              >
                {project.scenes.map((sc) => (
                  <option key={sc.sceneId} value={sc.sceneId}>
                    Scene {sc.sceneNumber}: {sc.slugline}
                  </option>
                ))}
              </select>
            )}
          </div>
          <ContinuityFloorplanSvg
            floorplan={activeScene.continuityFloorplan}
            shots={activeSceneShots}
            selectedShotId={selectedShot?.shotId ?? null}
            onSelectShot={(id) => onSelectShot(id)}
          />
        </div>
      )}

      {/* Shot List & Compiler Output */}
      {project.shots.length === 0 ? (
        <div className="card stack-sm">
          <div className="muted">
            {hasParsedScenes
              ? 'Screenplay parsed — generate your master-first shot list and 180° continuity floorplan.'
              : 'No shots generated yet. Go to Screenplay, parse your script, and click Generate Shot List.'}
          </div>
          <div className="toolbar">
            <button
              type="button"
              className="btn btn-primary"
              disabled={generatingShots || !hasParsedScenes}
              onClick={() => void handleGenerateShots()}
            >
              {generatingShots ? 'Generating Shot List…' : 'Generate Shot List'}
            </button>
          </div>
        </div>
      ) : (
        <div className="split-grid">
          {/* Shot Cards */}
          <div className="stack-sm">
            <h3>Shots ({project.shots.length})</h3>
            {project.shots.map((shot) => {
              const isSelected = shot.shotId === selectedShot?.shotId;
              const isBusy = busyShotId === shot.shotId;
              const lintErrs = (shot.lintResults ?? []).filter((l) => l.severity === 'error').length;
              const lintWarns = (shot.lintResults ?? []).filter((l) => l.severity === 'warning').length;
              return (
                <div
                  key={shot.shotId}
                  className="card stack-sm"
                  style={{
                    borderColor: isSelected ? 'var(--accent-cyan)' : undefined,
                  }}
                >
                  <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      style={{ padding: '4px 6px', fontWeight: 700, color: 'var(--text-primary)' }}
                      onClick={() => onSelectShot(shot.shotId)}
                    >
                      Shot {shot.shotCode} · {shot.shotSize} · {shot.durationSec}s
                    </button>
                    <div className="pill-row">
                      <span className="badge badge-violet">{shot.coverageRole}</span>
                      <span className="badge">{shot.cameraMovement}</span>
                      {lintErrs > 0 && <span className="badge badge-rose">{lintErrs} err</span>}
                      {lintWarns > 0 && <span className="badge badge-amber">{lintWarns} warn</span>}
                    </div>
                  </div>
                  <div className="secondary" style={{ fontSize: 12 }}>
                    {shot.description}
                  </div>
                  <div className="muted mono" style={{ fontSize: 11 }}>
                    {shot.lensSpec} · Zone {shot.cameraZoneSide} ({shot.cameraAzimuthDeg}°) ·{' '}
                    {shot.multimodalRefs.length} ref(s)
                  </div>
                  <div className="toolbar">
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleCompileShot(shot)}
                    >
                      {isBusy ? 'Working…' : 'Compile Prompt'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleValidateShot(shot, false)}
                    >
                      Validate Shot
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      disabled={isBusy}
                      onClick={() => void handleValidateShot(shot, true)}
                    >
                      Auto-Fix
                    </button>
                    <button
                      type="button"
                      className="btn btn-cyan btn-sm"
                      onClick={() =>
                        onSendShotToMediaLab(
                          shot,
                          compileByShot[shot.shotId]?.compiledPrompt ||
                            shot.compiledPrompt ||
                            shot.description
                        )
                      }
                    >
                      Generate Media
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Compiled Prompt, Token Cost & Lint Diagnostics */}
          <div className="card stack-sm">
            <div className="section-header" style={{ marginBottom: 2 }}>
              <h3>
                Compiler Workbench {selectedShot ? `— Shot ${selectedShot.shotCode}` : ''}
              </h3>
              {activeCompile?.costEstimate && (
                <span className="badge badge-amber" data-testid="token-cost-badge">
                  Est. {activeCompile.costEstimate.billedTokens?.toLocaleString() ?? '—'} tokens · $
                  {(activeCompile.costEstimate.estimatedUsd ?? 0).toFixed(4)}
                </span>
              )}
            </div>

            <PromptHighlighter prompt={activePrompt} />

            {activeCompile?.costEstimate && (
              <div className="card-subtle stack-sm">
                <div className="pill-row">
                  <span className="badge">
                    {activeCompile.costEstimate.width}×{activeCompile.costEstimate.height} @{' '}
                    {activeCompile.costEstimate.fps ?? 24}fps
                  </span>
                  <span className="badge">
                    Output: {activeCompile.costEstimate.outputDurationSec}s
                  </span>
                  {activeCompile.costEstimate.draftEstimatedUsd !== undefined && (
                    <span className="badge badge-emerald">
                      480p Draft: ${activeCompile.costEstimate.draftEstimatedUsd.toFixed(4)}
                    </span>
                  )}
                  {activeCompile.costEstimate.unmeasurableVideoSpike && (
                    <span className="badge badge-rose">Video Token Spike Warning</span>
                  )}
                </div>
              </div>
            )}

            {(activeCompile?.lintResult || activeValidate) && (
              <div className="card-subtle stack-sm">
                <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                  <strong>Pre-Flight Lint Diagnostics</strong>
                  <span
                    className={`badge ${
                      (activeValidate?.valid ?? activeCompile?.lintResult.valid)
                        ? 'badge-emerald'
                        : 'badge-rose'
                    }`}
                  >
                    {(activeValidate?.valid ?? activeCompile?.lintResult.valid)
                      ? 'Pre-Flight PASS'
                      : 'Action Required'}
                  </span>
                </div>
                {(
                  activeValidate?.errors.concat(activeValidate.warnings) ??
                  activeCompile?.lintResult.issues ??
                  []
                ).length === 0 ? (
                  <div className="muted" style={{ fontSize: 12 }}>
                    Zero Seedance API or prompt lint violations detected.
                  </div>
                ) : (
                  <div className="stack-sm">
                    {(
                      activeValidate?.errors.concat(activeValidate.warnings) ??
                      activeCompile?.lintResult.issues ??
                      []
                    ).map((iss, idx) => (
                      <div
                        key={`${iss.ruleId}-${idx}`}
                        className={`alert ${
                          iss.severity === 'error' ? 'alert-error' : 'alert-warn'
                        }`}
                      >
                        <strong className="mono">{iss.ruleId}</strong>: {iss.message}
                        {iss.remediation && (
                          <div style={{ fontSize: 12, marginTop: 3 }}>Fix: {iss.remediation}</div>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {activeCompile?.apiPayload && (
              <details className="card-subtle">
                <summary style={{ cursor: 'pointer', fontWeight: 600, fontSize: 12 }}>
                  Inspect Seedance ModelArk API Payload JSON
                </summary>
                <pre style={{ marginTop: 8 }}>
                  {JSON.stringify(activeCompile.apiPayload, null, 2)}
                </pre>
              </details>
            )}
          </div>
        </div>
      )}

      {/* 24fps SMPTE 5-Stem Spotting Sheet */}
      <div className="card stack-sm">
        <div className="section-header" style={{ marginBottom: 4 }}>
          <h3>24fps SMPTE 5-Stem Spotting Sheet ({filteredCues.length} cues)</h3>
          <div className="btn-group">
            {(['ALL', 'DX', 'BG', 'FOLEY', 'SFX', 'MX'] as const).map((stem) => (
              <button
                key={stem}
                type="button"
                className={`btn btn-sm ${stemFilter === stem ? 'btn-active' : ''}`}
                onClick={() => setStemFilter(stem)}
              >
                {stem}
              </button>
            ))}
          </div>
        </div>

        {filteredCues.length === 0 ? (
          <div className="muted">No spotting cues match this filter.</div>
        ) : (
          <div className="table-scroll">
            <table className="data-table">
              <thead>
                <tr>
                  <th>Cue ID</th>
                  <th>Stem</th>
                  <th>TC In (24fps)</th>
                  <th>TC Out</th>
                  <th>Shot</th>
                  <th>Routing</th>
                  <th>Description</th>
                </tr>
              </thead>
              <tbody>
                {filteredCues.map((cue) => (
                  <tr key={cue.cueId}>
                    <td className="mono">{cue.cueId}</td>
                    <td>
                      <span className="badge badge-violet">{cue.stem}</span>
                    </td>
                    <td className="mono">{cue.tcIn}</td>
                    <td className="mono">{cue.tcOut}</td>
                    <td className="mono">{cue.shotCode || cue.shotId}</td>
                    <td>{cue.audioSource}</td>
                    <td>{cue.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
};
