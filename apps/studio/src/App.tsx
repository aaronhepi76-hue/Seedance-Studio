import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AssetRecord, ScreenplayProject, Shot, TimelineProject } from '@seedance/core';
import { studioApi, type HealthResponse, type ProjectSummary } from './api/client';
import { ContextInspector } from './components/ContextInspector';
import { DirectorChatComposer } from './components/DirectorChatComposer';
import {
  DesktopNavRail,
  MobileBottomNav,
  MobileMoreSubNav,
  type StudioViewId,
} from './components/NavRail';
import { TopBar } from './components/TopBar';
import { parseStudioUrlParams } from './utils/deep-link';
import { AudioMixerView } from './views/AudioMixerView';
import { MediaLabView } from './views/MediaLabView';
import { PlatformPluginsView } from './views/PlatformPluginsView';
import { ScreenplayView } from './views/ScreenplayView';
import { ShotListView } from './views/ShotListView';
import { VideoEditorView } from './views/VideoEditorView';
import { WorkflowsView } from './views/WorkflowsView';

export const App: React.FC = () => {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [projects, setProjects] = useState<ProjectSummary[]>([]);
  const [activeProject, setActiveProject] = useState<ScreenplayProject | null>(null);
  const [activeView, setActiveView] = useState<StudioViewId>('screenplay');
  const [rightTab, setRightTab] = useState<'chat' | 'inspector'>('chat');
  const [rightCollapsed, setRightCollapsed] = useState(false);
  const [mobileDrawer, setMobileDrawer] = useState<'chat' | 'inspector' | null>(null);
  const [isCompactViewport, setIsCompactViewport] = useState<boolean>(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return false;
    }
    return window.matchMedia('(max-width: 1023px)').matches;
  });

  const [selectedShotId, setSelectedShotId] = useState<string | null>(null);
  const [selectedClipId, setSelectedClipId] = useState<string | null>(null);
  const [selectedAsset, setSelectedAsset] = useState<AssetRecord | null>(null);
  const [mediaPrefillPrompt, setMediaPrefillPrompt] = useState<string | undefined>(undefined);
  const [mediaPrefillShotId, setMediaPrefillShotId] = useState<string | undefined>(undefined);

  const [incomingPairCode, setIncomingPairCode] = useState<string | undefined>(undefined);
  const [banner, setBanner] = useState<{ kind: 'info' | 'error'; text: string } | null>(null);
  const [booting, setBooting] = useState(true);
  const loadSeqRef = useRef(0);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
      return;
    }
    const mql = window.matchMedia('(max-width: 1023px)');
    setIsCompactViewport(mql.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      setIsCompactViewport(event.matches);
      if (!event.matches) {
        setMobileDrawer(null);
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleChange);
      return () => mql.removeEventListener('change', handleChange);
    }
    if (typeof mql.addListener === 'function') {
      mql.addListener(handleChange);
      return () => mql.removeListener(handleChange);
    }
    return undefined;
  }, []);

  useEffect(() => {
    if (mobileDrawer === null || typeof window === 'undefined') {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setMobileDrawer(null);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [mobileDrawer]);

  const handleSelectView = useCallback((view: StudioViewId) => {
    setActiveView(view);
    setBanner((prev) => (prev?.kind === 'info' ? null : prev));
  }, []);

  const refreshProjectList = useCallback(async (): Promise<ProjectSummary[]> => {
    const res = await studioApi.listProjects();
    setProjects(res.projects);
    return res.projects;
  }, []);

  const loadProjectById = useCallback(async (id: string) => {
    const reqSeq = ++loadSeqRef.current;
    try {
      const res = await studioApi.getProject(id);
      if (reqSeq !== loadSeqRef.current) {
        return null;
      }
      setActiveProject(res.project);
      setSelectedShotId((prev) =>
        prev && res.project.shots.some((s) => s.shotId === prev)
          ? prev
          : res.project.shots[0]?.shotId ?? null
      );
      return res.project;
    } catch (err) {
      if (reqSeq === loadSeqRef.current) {
        setBanner({
          kind: 'error',
          text: err instanceof Error ? err.message : `Failed to load project "${id}"`,
        });
      }
      return null;
    }
  }, []);

  const reloadActiveProject = useCallback(async () => {
    if (!activeProject?.id) return;
    await loadProjectById(activeProject.id);
    await refreshProjectList();
  }, [activeProject?.id, loadProjectById, refreshProjectList]);

  const handleCreateProject = useCallback(async () => {
    try {
      const idx = projects.length + 1;
      const created = await studioApi.createProject({
        title: `Studio Project ${idx}`,
        targetModelProfile: 'seedance-2.5',
      });
      loadSeqRef.current += 1;
      setActiveProject(created.project);
      setSelectedShotId(null);
      setSelectedClipId(null);
      setSelectedAsset(null);
      await refreshProjectList();
      setActiveView('screenplay');
      setBanner({ kind: 'info', text: `Created "${created.project.title}".` });
    } catch (err) {
      setBanner({
        kind: 'error',
        text: err instanceof Error ? err.message : 'Failed to create project',
      });
    }
  }, [projects.length, refreshProjectList]);

  // Initial bootstrap: health + deep-link/share-intake handling + projects hydration
  useEffect(() => {
    let cancelled = false;

    const boot = async () => {
      try {
        studioApi
          .getHealth()
          .then((h) => {
            if (!cancelled) setHealth(h);
          })
          .catch(() => undefined);

        const urlParams = parseStudioUrlParams(
          typeof window !== 'undefined' ? window.location.search : ''
        );

        if (urlParams.pairCode) {
          setIncomingPairCode(urlParams.pairCode);
          setActiveView('plugins');
        }

        if (urlParams.parseError) {
          setBanner({ kind: 'error', text: urlParams.parseError });
        }

        // Case 1: /?import=<base64url> deep link -> auto-create project & parse screenplay
        if (urlParams.importPayload) {
          const imp = urlParams.importPayload;
          const created = await studioApi.createProject({
            title: imp.title || 'Mobile Imported Script',
            targetModelProfile: imp.targetModel || 'seedance-2.5',
          });
          const parsed = await studioApi.parseScreenplay(created.project.id, {
            content: imp.screenplay,
            format: imp.format,
          });
          if (!cancelled) {
            setActiveProject({ ...parsed.project, rawScreenplay: imp.screenplay });
            setActiveView('screenplay');
            setBanner({
              kind: 'info',
              text: `Imported "${parsed.project.title}" from deep link (${parsed.scenes.length} scene(s) parsed).`,
            });
            if (typeof window !== 'undefined' && window.history?.replaceState) {
              window.history.replaceState(
                {},
                '',
                `/?project=${encodeURIComponent(parsed.project.id)}`
              );
            }
          }
          await refreshProjectList();
          return;
        }

        // Case 2: /?project=<id> (including /share-intake redirect ?project=<id>&shared=<intakeId>&imported=1)
        const targetId = urlParams.projectId || urlParams.sharedId;
        if (targetId) {
          try {
            const loaded = await loadProjectById(targetId);
            if (loaded) {
              if (!cancelled) {
                if (urlParams.wasImportedFlag || urlParams.sharedId) {
                  setBanner({
                    kind: 'info',
                    text: `Loaded shared mobile project "${loaded.title}".`,
                  });
                }
                if (typeof window !== 'undefined' && window.history?.replaceState) {
                  window.history.replaceState(
                    {},
                    '',
                    `/?project=${encodeURIComponent(loaded.id)}`
                  );
                }
              }
              await refreshProjectList();
              return;
            }
          } catch {
            // Fall through to default project list if ID not found
          }
        }

        // Default: load existing projects or auto-create starter project
        const list = await refreshProjectList();
        if (cancelled) return;

        if (list.length > 0) {
          await loadProjectById(list[0]!.id);
        } else {
          const created = await studioApi.createProject({
            title: 'Untitled Seedance Production',
            targetModelProfile: 'seedance-2.5',
          });
          if (!cancelled) {
            setActiveProject(created.project);
            await refreshProjectList();
          }
        }
      } catch (err) {
        if (!cancelled) {
          setBanner({
            kind: 'error',
            text:
              err instanceof Error
                ? `Studio initialization warning: ${err.message}`
                : 'Unable to connect to @seedance/server',
          });
        }
      } finally {
        if (!cancelled) setBooting(false);
      }
    };

    void boot();
    return () => {
      cancelled = true;
    };
  }, [loadProjectById, refreshProjectList]);

  const selectedShot = useMemo<Shot | null>(() => {
    if (!activeProject) return null;
    return (
      activeProject.shots.find((s) => s.shotId === selectedShotId) ??
      activeProject.shots[0] ??
      null
    );
  }, [activeProject, selectedShotId]);

  const selectedClip = useMemo(() => {
    if (!activeProject?.timeline || !selectedClipId) return null;
    for (const track of activeProject.timeline.tracks) {
      const found = track.clips.find((c) => c.id === selectedClipId);
      if (found) return found;
    }
    return null;
  }, [activeProject, selectedClipId]);

  const handleProjectUpdated = useCallback(
    (updated: ScreenplayProject) => {
      setActiveProject((prev) =>
        prev &&
        prev.id === updated.id &&
        updated.rawScreenplay === undefined &&
        prev.rawScreenplay !== undefined
          ? { ...updated, rawScreenplay: prev.rawScreenplay }
          : updated
      );
      void refreshProjectList().catch(() => undefined);
    },
    [refreshProjectList]
  );

  const handleTimelineUpdated = useCallback(
    (projectId: string, timeline: TimelineProject) => {
      setActiveProject((prev) => {
        if (!prev || prev.id !== projectId) return prev;
        if (prev.timeline && timeline.revision < prev.timeline.revision) {
          return prev;
        }
        return { ...prev, timeline };
      });
    },
    []
  );

  const handleSendShotToMediaLab = useCallback(
    (shot: Shot, compiledPrompt: string) => {
      setSelectedShotId(shot.shotId);
      setMediaPrefillShotId(shot.shotId);
      setMediaPrefillPrompt(compiledPrompt);
      handleSelectView('media');
    },
    [handleSelectView]
  );

  const renderRightContent = (tab: 'chat' | 'inspector') =>
    booting && !activeProject ? (
      <div className="card muted">Initializing Director panel…</div>
    ) : tab === 'chat' ? (
      <DirectorChatComposer
        project={activeProject}
        onProjectMutated={reloadActiveProject}
        onProjectReplaced={handleProjectUpdated}
      />
    ) : (
      <ContextInspector
        project={activeProject}
        selectedShot={selectedShot}
        selectedClip={selectedClip}
        selectedAsset={selectedAsset}
        onProjectUpdated={handleProjectUpdated}
        onTimelineEdited={reloadActiveProject}
      />
    );

  return (
    <div className="studio-app">
      {/* Mobile/Tablet Slide-Over Drawer (mounted before studio-shell so modal dialog controls are focus-first in DOM order) */}
      {mobileDrawer !== null && (
        <div
          className="mobile-drawer"
          role="dialog"
          aria-modal="true"
          aria-label={mobileDrawer === 'chat' ? 'Director Chat Drawer' : 'Inspector Drawer'}
        >
          <div className="mobile-drawer-header">
            <div className="btn-group">
              <button
                type="button"
                className={`btn btn-sm ${mobileDrawer === 'chat' ? 'btn-active' : ''}`}
                onClick={() => setMobileDrawer('chat')}
              >
                Director Chat
              </button>
              <button
                type="button"
                className={`btn btn-sm ${mobileDrawer === 'inspector' ? 'btn-active' : ''}`}
                onClick={() => setMobileDrawer('inspector')}
              >
                Inspector
              </button>
            </div>
            <button
              type="button"
              className="btn mobile-drawer-close"
              onClick={() => setMobileDrawer(null)}
              aria-label="Close drawer"
            >
              ✕
            </button>
          </div>
          <div className="right-pane-body">{renderRightContent(mobileDrawer)}</div>
        </div>
      )}

      <TopBar
        projects={projects}
        activeProjectId={activeProject?.id ?? null}
        onSelectProject={(id) => {
          setSelectedShotId(null);
          setSelectedClipId(null);
          setSelectedAsset(null);
          void loadProjectById(id);
        }}
        onCreateProject={() => void handleCreateProject()}
        health={health}
        rightCollapsed={rightCollapsed}
        onToggleRightPane={() => setRightCollapsed((c) => !c)}
        onOpenMobileDrawer={(tab) => setMobileDrawer(tab)}
        ariaHidden={mobileDrawer !== null}
      />

      <div
        className={`studio-shell ${rightCollapsed ? 'right-collapsed' : ''}`}
        aria-hidden={mobileDrawer !== null || undefined}
      >
        <DesktopNavRail
          activeView={activeView}
          onSelectView={handleSelectView}
          health={health}
          shotCount={activeProject?.shots.length ?? 0}
          assetCount={activeProject?.assets.length ?? 0}
        />

        <main className="studio-main">
          <MobileMoreSubNav activeView={activeView} onSelectView={handleSelectView} />
          {banner && (
            <div
              className={`alert ${banner.kind === 'error' ? 'alert-error' : 'alert-info'} toolbar`}
              style={{ justifyContent: 'space-between' }}
              role={banner.kind === 'error' ? 'alert' : 'status'}
            >
              <span>{banner.text}</span>
              <button
                type="button"
                className="btn btn-sm btn-ghost"
                onClick={() => setBanner(null)}
                aria-label="Dismiss notification"
              >
                ✕
              </button>
            </div>
          )}

          {booting && !activeProject ? (
            <div className="card muted">Initializing Seedance Director Studio…</div>
          ) : !activeProject ? (
            <div className="card stack-sm">
              <h3>No Active Project</h3>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleCreateProject()}
              >
                Create First Project
              </button>
            </div>
          ) : (
            <>
              {activeView === 'screenplay' && (
                <ScreenplayView
                  project={activeProject}
                  onProjectUpdated={handleProjectUpdated}
                  onNavigateToShots={() => handleSelectView('shots')}
                />
              )}

              {activeView === 'shots' && (
                <ShotListView
                  project={activeProject}
                  selectedShotId={selectedShotId}
                  onSelectShot={setSelectedShotId}
                  onProjectUpdated={handleProjectUpdated}
                  onSendShotToMediaLab={handleSendShotToMediaLab}
                />
              )}

              {activeView === 'media' && (
                <MediaLabView
                  project={activeProject}
                  prefillPrompt={mediaPrefillPrompt}
                  prefillShotId={mediaPrefillShotId}
                  onSelectAsset={(asset) => {
                    setSelectedAsset(asset);
                    setRightTab('inspector');
                  }}
                  onProjectMutated={reloadActiveProject}
                  onAddedToTimeline={() => undefined}
                />
              )}

              {activeView === 'editor' && (
                <VideoEditorView
                  project={activeProject}
                  selectedClipId={selectedClipId}
                  onSelectClip={setSelectedClipId}
                  onTimelineMutated={reloadActiveProject}
                />
              )}

              {activeView === 'audio' && (
                <AudioMixerView
                  project={activeProject}
                  onProjectMutated={reloadActiveProject}
                  onTimelineUpdated={handleTimelineUpdated}
                />
              )}

              {activeView === 'workflows' && (
                <WorkflowsView
                  project={activeProject}
                  onProjectMutated={reloadActiveProject}
                />
              )}

              {activeView === 'plugins' && (
                <PlatformPluginsView
                  project={activeProject}
                  incomingPairCode={incomingPairCode}
                />
              )}
            </>
          )}
        </main>

        {/* Desktop Right Pane (mounted only on >=1024px desktop viewports when expanded) */}
        {!isCompactViewport && !rightCollapsed && (
          <aside className="studio-right" aria-label="AI Director and Inspector Panel">
            <div className="right-tabs" role="tablist" aria-label="Right panel tabs">
              <button
                type="button"
                role="tab"
                className="right-tab-btn"
                aria-selected={rightTab === 'chat'}
                onClick={() => setRightTab('chat')}
              >
                Director Chat
              </button>
              <button
                type="button"
                role="tab"
                className="right-tab-btn"
                aria-selected={rightTab === 'inspector'}
                onClick={() => setRightTab('inspector')}
              >
                Inspector
              </button>
            </div>
            <div className="right-pane-body">{renderRightContent(rightTab)}</div>
          </aside>
        )}
      </div>

      {/* Mobile Sticky Bottom Navigation (<768px only) */}
      <MobileBottomNav
        activeView={activeView}
        onSelectView={handleSelectView}
        ariaHidden={mobileDrawer !== null}
      />
    </div>
  );
};

export default App;
