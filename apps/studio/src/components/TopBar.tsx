import React from 'react';
import type { HealthResponse, ProjectSummary } from '../api/client';

export interface TopBarProps {
  projects: ProjectSummary[];
  activeProjectId: string | null;
  onSelectProject: (id: string) => void;
  onCreateProject: () => void;
  health: HealthResponse | null;
  rightCollapsed: boolean;
  onToggleRightPane: () => void;
  onOpenMobileDrawer: (tab: 'chat' | 'inspector') => void;
  ariaHidden?: boolean;
}

export const TopBar: React.FC<TopBarProps> = ({
  projects,
  activeProjectId,
  onSelectProject,
  onCreateProject,
  health,
  rightCollapsed,
  onToggleRightPane,
  onOpenMobileDrawer,
  ariaHidden,
}) => {
  return (
    <header className="studio-topbar" aria-hidden={ariaHidden || undefined}>
      <div className="topbar-brand">
        <span className="topbar-brand-dot" aria-hidden="true" />
        <span className="topbar-brand-text">Seedance Director Studio</span>
      </div>

      <div className="topbar-project-controls">
        <select
          className="topbar-project-select"
          aria-label="Active project"
          value={activeProjectId ?? ''}
          onChange={(e) => {
            if (e.target.value) onSelectProject(e.target.value);
          }}
        >
          {projects.length === 0 && <option value="">Loading projects…</option>}
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.title} ({p.shotCount} shots)
            </option>
          ))}
        </select>

        <button
          type="button"
          className="btn btn-primary"
          onClick={onCreateProject}
          aria-label="New project"
          style={{ minWidth: 44 }}
        >
          + New
        </button>
      </div>

      <div className="topbar-actions">
        <span
          className={`badge topbar-desktop-only ${
            health?.ffmpegAvailable ? 'badge-emerald' : 'badge-amber'
          }`}
        >
          {health?.status === 'ok'
            ? health.ffmpegAvailable
              ? 'FFmpeg Ready'
              : 'API Online'
            : 'Offline'}
        </span>

        <button
          type="button"
          className="btn btn-sm topbar-desktop-only"
          onClick={onToggleRightPane}
          aria-pressed={!rightCollapsed}
        >
          {rightCollapsed ? 'Show AI Panel' : 'Hide AI Panel'}
        </button>

        <button
          type="button"
          className="btn topbar-mobile-only"
          onClick={() => onOpenMobileDrawer('chat')}
          aria-label="Open Director Chat"
        >
          Chat
        </button>

        <button
          type="button"
          className="btn topbar-mobile-only"
          onClick={() => onOpenMobileDrawer('inspector')}
          aria-label="Open Inspector"
        >
          Info
        </button>
      </div>
    </header>
  );
};
