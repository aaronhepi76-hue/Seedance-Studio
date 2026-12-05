import React, { useEffect, useRef, useState } from 'react';
import type { AudioMode, ScreenplayProject, VisualBible } from '@seedance/core';
import { studioApi, type ParseWarningItem } from '../api/client';
import { SAMPLE_FOUNTAIN_SCREENPLAY } from '../utils/samples';

function formatParseWarning(warning: string | ParseWarningItem): string {
  if (typeof warning === 'string') return warning;
  const code = warning.code ? `[${warning.code}] ` : '';
  const loc = warning.line !== undefined ? ` (line ${warning.line})` : '';
  return `${code}${warning.message}${loc}`;
}

export interface ScreenplayViewProps {
  project: ScreenplayProject;
  onProjectUpdated: (project: ScreenplayProject) => void;
  onNavigateToShots: () => void;
}

type BibleTab = 'characters' | 'locations' | 'props' | 'audio';

export const ScreenplayView: React.FC<ScreenplayViewProps> = ({
  project,
  onProjectUpdated,
  onNavigateToShots,
}) => {
  const [content, setContent] = useState(project.rawScreenplay ?? '');
  const [format, setFormat] = useState<'auto' | 'fountain' | 'fdx' | 'markdown' | 'plaintext'>('auto');
  const [pacing, setPacing] = useState<'tight' | 'balanced' | 'long_take'>('balanced');
  const [audioMode, setAudioMode] = useState<AudioMode>(project.globalStyle?.audioMode ?? 'native_full');
  const [bibleTab, setBibleTab] = useState<BibleTab>('characters');
  const [warnings, setWarnings] = useState<string[]>([]);
  const [busy, setBusy] = useState<'parse' | 'shots' | 'save-bible' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [assetUriDrafts, setAssetUriDrafts] = useState<Record<string, string>>({});
  const pendingAudioPatchRef = useRef<{
    mode: AudioMode;
    promise: Promise<boolean>;
  } | null>(null);
  const lastProjectIdRef = useRef(project.id);

  useEffect(() => {
    const projectChanged = lastProjectIdRef.current !== project.id;
    lastProjectIdRef.current = project.id;
    if (project.rawScreenplay !== undefined) {
      setContent(project.rawScreenplay);
    } else if (projectChanged) {
      setContent('');
    }
  }, [project.id, project.rawScreenplay]);

  useEffect(() => {
    setAudioMode(project.globalStyle?.audioMode ?? 'native_full');
  }, [project.id, project.globalStyle?.audioMode]);

  useEffect(() => {
    const nextDrafts: Record<string, string> = {};
    for (const c of project.visualBible?.characters ?? []) {
      nextDrafts[c.id] = c.assetLibraryUri ?? '';
    }
    setAssetUriDrafts(nextDrafts);
  }, [project.id, project.revision]);

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const ext = file.name.toLowerCase();
    if (ext.endsWith('.fdx') || ext.endsWith('.xml')) setFormat('fdx');
    else if (ext.endsWith('.fountain')) setFormat('fountain');
    else if (ext.endsWith('.md')) setFormat('markdown');
    else setFormat('plaintext');

    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        setContent(reader.result);
        setNotice(`Loaded "${file.name}" (${reader.result.length} chars). Click Parse Screenplay.`);
      }
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleAudioModeChange = (nextMode: AudioMode) => {
    setAudioMode(nextMode);
    if (nextMode === project.globalStyle?.audioMode) return;
    setError(null);
    const entry: { mode: AudioMode; promise: Promise<boolean> } = {
      mode: nextMode,
      promise: studioApi
        .patchProject(project.id, { globalStyle: { audioMode: nextMode } })
        .then((res) => {
          onProjectUpdated(res.project);
          return true;
        })
        .catch((err) => {
          setAudioMode(project.globalStyle?.audioMode ?? 'native_full');
          setError(err instanceof Error ? err.message : 'Failed to save audio generation mode');
          return false;
        })
        .finally(() => {
          if (pendingAudioPatchRef.current === entry) {
            pendingAudioPatchRef.current = null;
          }
        }),
    };
    pendingAudioPatchRef.current = entry;
  };

  const handleParse = async () => {
    if (!content.trim()) {
      setError('Paste a screenplay or click Load Sample before parsing.');
      return;
    }
    setBusy('parse');
    setError(null);
    setNotice(null);
    try {
      const res = await studioApi.parseScreenplay(project.id, {
        content,
        format,
      });
      setWarnings((res.warnings ?? []).map(formatParseWarning));
      onProjectUpdated({ ...res.project, rawScreenplay: content });
      setNotice(
        `Parsed ${res.scenes.length} scene(s) and extracted ${res.visualBible.characters.length} character(s) (${res.format}).`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Screenplay parsing failed');
    } finally {
      setBusy(null);
    }
  };

  const handleGenerateShots = async () => {
    setBusy('shots');
    setError(null);
    setNotice(null);
    try {
      let audioModeSynced = audioMode === project.globalStyle?.audioMode;
      const pending = pendingAudioPatchRef.current;
      if (pending) {
        const ok = await pending.promise;
        if (ok && pending.mode === audioMode) {
          audioModeSynced = true;
        }
      }
      if (!audioModeSynced) {
        const patched = await studioApi.patchProject(project.id, {
          globalStyle: { audioMode },
        });
        onProjectUpdated(patched.project);
      }
      const res = await studioApi.generateShots(project.id, {
        targetModel: project.targetModelProfile,
        pacing,
        audioMode,
      });
      const refreshed = await studioApi.getProject(project.id);
      onProjectUpdated(refreshed.project);
      setNotice(
        `Generated ${res.shots.length} shot(s) & ${res.spottingSheet.cues.length} SMPTE spotting cue(s) for ${res.modelProfileId}.`
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Shot generation failed');
    } finally {
      setBusy(null);
    }
  };

  const handleSaveCharacterAssetUri = async (characterId: string) => {
    const uri = (assetUriDrafts[characterId] ?? '').trim();
    setBusy('save-bible');
    setError(null);
    try {
      const nextBible: VisualBible = {
        ...project.visualBible,
        characters: project.visualBible.characters.map((ch) =>
          ch.id === characterId
            ? {
                ...ch,
                assetLibraryUri: uri || undefined,
                realHumanFacePolicy: uri.startsWith('asset://')
                  ? 'asset_library_verified'
                  : ch.realHumanFacePolicy === 'asset_library_verified'
                    ? 'stylized_ai'
                    : ch.realHumanFacePolicy,
              }
            : ch
        ),
      };
      const res = await studioApi.patchProject(project.id, { visualBible: nextBible });
      onProjectUpdated(res.project);
      setNotice('Updated Visual Bible character asset:// compliance.');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update Visual Bible');
    } finally {
      setBusy(null);
    }
  };

  const astScenes = project.screenplayAst?.scenes ?? [];
  const fidelityReport = project.screenplayAst?.fidelityReport;

  return (
    <section className="stack-md" aria-label="Screenplay workspace">
      <div className="section-header">
        <div>
          <h2>Screenplay &amp; Visual Bible</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Import Fountain, Final Draft (.fdx), Markdown, or plain text to extract scenes,
            Visual Bible continuity anchors, and Seedance shot breakdowns.
          </div>
        </div>
        <div className="pill-row">
          <span className="badge badge-cyan">{astScenes.length} AST Scenes</span>
          <span className="badge badge-amber">{project.shots.length} Shots</span>
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {/* Editor Card */}
      <div className="card stack-sm">
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="toolbar">
            <select
              aria-label="Screenplay format"
              value={format}
              onChange={(e) =>
                setFormat(e.target.value as 'auto' | 'fountain' | 'fdx' | 'markdown' | 'plaintext')
              }
              style={{ width: 'auto', minWidth: 135 }}
            >
              <option value="auto">Auto Detect</option>
              <option value="fountain">Fountain (.fountain)</option>
              <option value="fdx">Final Draft (.fdx)</option>
              <option value="markdown">Markdown (.md)</option>
              <option value="plaintext">Plain Text (.txt)</option>
            </select>

            <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
              Upload File
              <input
                type="file"
                accept=".fountain,.fdx,.md,.txt,.xml"
                aria-label="Upload screenplay file"
                onChange={handleFileUpload}
                style={{ display: 'none' }}
              />
            </label>

            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setContent(SAMPLE_FOUNTAIN_SCREENPLAY);
                setFormat('fountain');
                setNotice('Loaded sample Fountain script "NEON RAIN".');
              }}
            >
              Load Sample
            </button>
          </div>

          <button
            type="button"
            className="btn btn-primary"
            onClick={() => void handleParse()}
            disabled={busy !== null}
          >
            {busy === 'parse' ? 'Parsing…' : 'Parse Screenplay'}
          </button>
        </div>

        <textarea
          aria-label="Screenplay editor"
          rows={12}
          placeholder="Paste Fountain, Final Draft XML (.fdx), Markdown, or plain-text screenplay here — or click Load Sample..."
          value={content}
          onChange={(e) => setContent(e.target.value)}
        />

        {warnings.length > 0 && (
          <div className="alert alert-warn">
            <strong>Parser Notes:</strong> {warnings.join(' · ')}
          </div>
        )}

        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="toolbar">
            <select
              aria-label="Shot pacing"
              value={pacing}
              onChange={(e) => setPacing(e.target.value as 'tight' | 'balanced' | 'long_take')}
              style={{ width: 'auto', minWidth: 145 }}
            >
              <option value="tight">Pacing: Tight (4–5s)</option>
              <option value="balanced">Pacing: Balanced</option>
              <option value="long_take">Pacing: Long Take</option>
            </select>

            <select
              aria-label="Audio generation mode"
              value={audioMode}
              onChange={(e) => handleAudioModeChange(e.target.value as AudioMode)}
              style={{ width: 'auto', minWidth: 185 }}
            >
              <option value="native_full">Audio: Seedance Native Full</option>
              <option value="native_dialogue_sfx_no_bgm">Audio: Native DX/SFX (No BGM)</option>
              <option value="silent_for_daw">Audio: Silent for DAW Mix</option>
            </select>
          </div>

          <div className="toolbar">
            <button
              type="button"
              className="btn btn-cyan"
              onClick={() => void handleGenerateShots()}
              disabled={busy !== null || astScenes.length === 0}
            >
              {busy === 'shots' ? 'Generating Shots…' : 'Generate Shot List'}
            </button>
            {project.shots.length > 0 && (
              <button type="button" className="btn" onClick={onNavigateToShots}>
                Open Shot List →
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Scenes & Visual Bible */}
      <div className="split-grid">
        {/* Scene Breakdown */}
        <div className="card stack-sm">
          <div className="section-header" style={{ marginBottom: 2 }}>
            <h3>Parsed Scenes ({astScenes.length})</h3>
            <span className="muted" style={{ fontSize: 12 }}>
              1/8 page ≈ 7.5s
            </span>
          </div>
          {astScenes.length === 0 ? (
            <div className="muted">
              No parsed scenes yet. Load a sample script and click Parse Screenplay.
            </div>
          ) : (
            <div className="stack-sm">
              {astScenes.map((sc) => (
                <div key={sc.sceneId} className="card-subtle stack-sm">
                  <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                    <strong className="mono" style={{ fontSize: 12 }}>
                      Scene {sc.sceneNumber}: {sc.slugline}
                    </strong>
                    <span className="badge badge-amber">
                      {sc.pageEighths}/8 pg · ~{sc.estimatedDurationSec}s
                    </span>
                  </div>
                  <div className="pill-row">
                    <span className="badge">{sc.intExt}</span>
                    <span className="badge">{sc.timeOfDay}</span>
                    {sc.omitted && <span className="badge badge-rose">OMITTED</span>}
                    {sc.elements.length > 0 && (
                      <span className="badge">{sc.elements.length} elements</span>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {fidelityReport && (
            <div className="card-subtle stack-sm">
              <h3>FDX Conversion Fidelity Report</h3>
              <div className="pill-row">
                <span className="badge badge-emerald">
                  Preserved: {fidelityReport.preserved.length}
                </span>
                <span className="badge badge-amber">
                  Approximated: {fidelityReport.approximated.length}
                </span>
                <span className="badge badge-rose">
                  Dropped: {fidelityReport.dropped.length}
                </span>
                <span className="badge">
                  Dual Dialogue: {fidelityReport.dualDialogueCount}
                </span>
                <span className="badge">
                  Script Notes: {fidelityReport.scriptNotesCount}
                </span>
              </div>
            </div>
          )}
        </div>

        {/* Visual Bible */}
        <div className="card stack-sm">
          <div className="section-header" style={{ marginBottom: 2 }}>
            <h3>Visual Bible</h3>
            <div className="btn-group" role="tablist" aria-label="Visual Bible tabs">
              {(
                [
                  ['characters', `Cast (${project.visualBible.characters.length})`],
                  ['locations', `Locations (${project.visualBible.locations.length})`],
                  ['props', `Props (${project.visualBible.props.length})`],
                  ['audio', `Audio (${project.visualBible.audioMotifs.length})`],
                ] as const
              ).map(([tab, label]) => (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={bibleTab === tab}
                  className={`btn btn-sm ${bibleTab === tab ? 'btn-active' : ''}`}
                  onClick={() => setBibleTab(tab)}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          {bibleTab === 'characters' && (
            <div className="stack-sm">
              {project.visualBible.characters.length === 0 ? (
                <div className="muted">Characters appear here after screenplay parsing.</div>
              ) : (
                project.visualBible.characters.map((ch) => (
                  <div key={ch.id} className="card-subtle stack-sm">
                    <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                      <strong>{ch.name}</strong>
                      <span
                        className={`badge ${
                          ch.realHumanFacePolicy === 'unverified_real_photo'
                            ? 'badge-rose'
                            : ch.realHumanFacePolicy === 'asset_library_verified'
                              ? 'badge-emerald'
                              : 'badge-cyan'
                        }`}
                      >
                        {ch.realHumanFacePolicy}
                      </span>
                    </div>
                    <div className="secondary" style={{ fontSize: 12 }}>
                      {ch.canonicalDescription}
                    </div>
                    <div className="pill-row">
                      <span className="badge">
                        Voice: {ch.voiceProfile.timbre} ({ch.voiceProfile.language})
                      </span>
                      {ch.wardrobeStates.length > 0 && (
                        <span className="badge">
                          Wardrobe: {ch.wardrobeStates.map((w) => w.label).join(', ')}
                        </span>
                      )}
                    </div>
                    <div className="toolbar">
                      <input
                        type="text"
                        aria-label={`Asset URI for ${ch.name}`}
                        placeholder="asset://character_id (required for real faces)"
                        value={assetUriDrafts[ch.id] ?? ''}
                        onChange={(e) =>
                          setAssetUriDrafts((prev) => ({
                            ...prev,
                            [ch.id]: e.target.value,
                          }))
                        }
                        style={{ flex: '1 1 160px' }}
                      />
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={busy !== null}
                        onClick={() => void handleSaveCharacterAssetUri(ch.id)}
                      >
                        Bind asset://
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {bibleTab === 'locations' && (
            <div className="stack-sm">
              {project.visualBible.locations.length === 0 ? (
                <div className="muted">No locations extracted yet.</div>
              ) : (
                project.visualBible.locations.map((loc) => (
                  <div key={loc.id} className="card-subtle stack-sm">
                    <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                      <strong>{loc.name}</strong>
                      <span className="badge badge-amber">
                        {loc.intExt} · {loc.timeOfDay}
                      </span>
                    </div>
                    <div className="secondary" style={{ fontSize: 12 }}>
                      Lighting: {loc.lightingSpec} ({loc.keyLightDirection})
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      Room tone: {loc.roomToneSpec}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}

          {bibleTab === 'props' && (
            <div className="stack-sm">
              {project.visualBible.props.length === 0 ? (
                <div className="muted">No props extracted yet.</div>
              ) : (
                project.visualBible.props.map((prop) => (
                  <div key={prop.id} className="card-subtle stack-sm">
                    <strong>{prop.name}</strong>
                    {prop.description && (
                      <div className="secondary" style={{ fontSize: 12 }}>
                        {prop.description}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          )}

          {bibleTab === 'audio' && (
            <div className="stack-sm">
              {project.visualBible.audioMotifs.length === 0 ? (
                <div className="muted">No audio motifs extracted yet.</div>
              ) : (
                project.visualBible.audioMotifs.map((m) => (
                  <div key={m.id} className="card-subtle stack-sm">
                    <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                      <strong>{m.name}</strong>
                      <span className="badge badge-violet">{m.stem}</span>
                    </div>
                    <div className="secondary" style={{ fontSize: 12 }}>
                      {m.description}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
};
