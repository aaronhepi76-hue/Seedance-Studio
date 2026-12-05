import React from 'react';
import type { HealthResponse } from '../api/client';

export type StudioViewId =
  | 'screenplay'
  | 'shots'
  | 'media'
  | 'editor'
  | 'audio'
  | 'workflows'
  | 'plugins';

export interface StudioNavItem {
  id: StudioViewId;
  label: string;
  shortLabel: string;
  icon: string;
}

export const STUDIO_NAV_ITEMS: readonly StudioNavItem[] = [
  { id: 'screenplay', label: 'Screenplay', shortLabel: 'Script', icon: '✎' },
  { id: 'shots', label: 'Shot List & Seedance', shortLabel: 'Shots', icon: '◎' },
  { id: 'media', label: 'Media Lab', shortLabel: 'Media', icon: '❖' },
  { id: 'editor', label: 'Video Editor (NLE)', shortLabel: 'Editor', icon: '▤' },
  { id: 'audio', label: 'Audio / DAW Mixer', shortLabel: 'Audio', icon: '♫' },
  { id: 'workflows', label: 'Workflows', shortLabel: 'Flows', icon: '☍' },
  { id: 'plugins', label: 'Platform Plugins', shortLabel: 'Plugins', icon: '⚡' },
];

export interface NavRailProps {
  activeView: StudioViewId;
  onSelectView: (view: StudioViewId) => void;
  health: HealthResponse | null;
  shotCount: number;
  assetCount: number;
}

export const DesktopNavRail: React.FC<NavRailProps> = ({
  activeView,
  onSelectView,
  health,
  shotCount,
  assetCount,
}) => {
  return (
    <aside className="desktop-rail">
      <nav aria-label="Studio navigation" className="rail-nav-list">
        {STUDIO_NAV_ITEMS.map((item) => {
          const isActive = item.id === activeView;
          const count =
            item.id === 'shots'
              ? shotCount
              : item.id === 'media'
                ? assetCount
                : null;
          return (
            <button
              key={item.id}
              type="button"
              className="rail-nav-btn"
              aria-current={isActive ? 'page' : undefined}
              onClick={() => onSelectView(item.id)}
            >
              <span className="rail-nav-left">
                <span aria-hidden="true">{item.icon}</span>
                <span className="truncate">{item.label}</span>
              </span>
              {count !== null && count > 0 && <span className="badge">{count}</span>}
            </button>
          );
        })}
      </nav>

      <div className="rail-footer">
        <div className="pill-row">
          <span
            className={`badge ${health?.status === 'ok' ? 'badge-emerald' : 'badge-amber'}`}
          >
            Server: {health?.status === 'ok' ? 'Online' : 'Connecting'}
          </span>
          <span
            className={`badge ${health?.ffmpegAvailable ? 'badge-cyan' : 'badge-rose'}`}
          >
            FFmpeg: {health?.ffmpegAvailable ? 'Ready' : 'Fallback'}
          </span>
        </div>
        {health?.providersReady && (
          <div className="muted" style={{ fontSize: 11 }}>
            Providers ready: {health.providersReady.length}
          </div>
        )}
      </div>
    </aside>
  );
};

export interface MobileBottomNavProps {
  activeView: StudioViewId;
  onSelectView: (view: StudioViewId) => void;
  ariaHidden?: boolean;
}

export const PRIMARY_MOBILE_VIEWS: readonly StudioViewId[] = [
  'screenplay',
  'shots',
  'editor',
  'audio',
];
export const MORE_VIEWS: readonly StudioViewId[] = ['plugins', 'media', 'workflows'];

export const MobileMoreSubNav: React.FC<MobileBottomNavProps> = ({
  activeView,
  onSelectView,
}) => {
  if (!MORE_VIEWS.includes(activeView)) {
    return null;
  }

  return (
    <div className="mobile-more-subnav" role="tablist" aria-label="More studio workspaces">
      {MORE_VIEWS.map((viewId) => {
        const item = STUDIO_NAV_ITEMS.find((i) => i.id === viewId)!;
        const active = activeView === viewId;
        return (
          <button
            key={viewId}
            type="button"
            role="tab"
            aria-selected={active}
            className={`mobile-more-pill ${active ? 'mobile-more-pill-active' : ''}`}
            onClick={() => onSelectView(viewId)}
          >
            <span aria-hidden="true">{item.icon}</span>
            <span>{item.label}</span>
          </button>
        );
      })}
    </div>
  );
};

export const MobileBottomNav: React.FC<MobileBottomNavProps> = ({
  activeView,
  onSelectView,
  ariaHidden,
}) => {
  const moreActive = MORE_VIEWS.includes(activeView);

  return (
    <nav
      className="mobile-bottom-nav"
      aria-label="Mobile navigation"
      aria-hidden={ariaHidden || undefined}
    >
      {PRIMARY_MOBILE_VIEWS.map((viewId) => {
        const item = STUDIO_NAV_ITEMS.find((i) => i.id === viewId)!;
        const active = activeView === viewId;
        return (
          <button
            key={viewId}
            type="button"
            className="mobile-nav-btn"
            aria-current={active ? 'page' : undefined}
            onClick={() => onSelectView(viewId)}
          >
            <span aria-hidden="true" style={{ fontSize: 15 }}>
              {item.icon}
            </span>
            <span>{item.shortLabel}</span>
          </button>
        );
      })}
      <button
        type="button"
        className={`mobile-nav-btn ${moreActive ? 'mobile-nav-active' : ''}`}
        aria-label="More & Platform Plugins"
        aria-current={moreActive ? 'page' : undefined}
        onClick={() => onSelectView('plugins')}
      >
        <span aria-hidden="true" style={{ fontSize: 15 }}>
          ⋯
        </span>
        <span>More</span>
      </button>
    </nav>
  );
};
