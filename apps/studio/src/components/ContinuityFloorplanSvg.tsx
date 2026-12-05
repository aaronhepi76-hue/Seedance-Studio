import React from 'react';
import type {
  CameraZoneSide,
  ContinuityFloorplan,
  EyelineDirection,
  FrameSide,
  Shot,
  ShotSize,
} from '@seedance/core';

export interface FloorplanSubjectNode {
  characterId: string;
  characterName: string;
  initials: string;
  frameSide: FrameSide;
  eyeline: EyelineDirection;
  x: number;
  y: number;
  isOffscreen: boolean;
  eyelineDx: number;
  eyelineDy: number;
}

export interface FloorplanCameraNode {
  shotId: string;
  shotCode: string;
  shotSize: ShotSize;
  coverageRole: string;
  cameraZoneSide: CameraZoneSide;
  cameraAzimuthDeg: number;
  x: number;
  y: number;
  aimAngleDeg: number;
  fovHalfDeg: number;
  isAxisViolation: boolean;
  isJumpCutWarning: boolean;
  isIntentionalCross: boolean;
  isNeutralBridge: boolean;
}

export interface FloorplanGeometry {
  viewBoxWidth: 420;
  viewBoxHeight: 260;
  cx: 210;
  cy: 130;
  stageRadius: 96;
  lineOfActionDeg: number;
  safeZoneSide: CameraZoneSide;
  subjects: FloorplanSubjectNode[];
  cameras: FloorplanCameraNode[];
  keyLightPos: { x: number; y: number; label: string };
  violationCount: number;
  warningCount: number;
}

const SHOT_SIZE_RANK: Record<ShotSize, number> = {
  EWS: 0,
  WS: 1,
  MWS: 2,
  MS: 3,
  MCU: 4,
  CU: 5,
  ECU: 6,
};

const FOV_HALF_BY_SIZE: Record<ShotSize, number> = {
  EWS: 28,
  WS: 26,
  MWS: 21,
  MS: 18,
  MCU: 14,
  CU: 12,
  ECU: 9,
};

export const CAMERA_PIN_RADIUS = 12;
export const MIN_CAMERA_PIN_SEPARATION = 28;
const TARGET_PIN_SEPARATION = 28.5;
const CAMERA_RADIAL_RINGS = [74, 45, 104] as const;
const CAMERA_ANGLE_OFFSETS_DEG = [
  0, 10, -10, 20, -20, 30, -30, 42, -42, 54, -54, 66, -66, 80, -80, 96, -96, 112, -112, 130, -130,
] as const;
const AXIS_MARGIN_Y = 14;
const VIEWBOX_PAD = 16;

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

function polarToCameraXY(
  deg: number,
  radius: number,
  zone: CameraZoneSide,
  cx: number,
  cy: number
): { x: number; y: number } {
  const rad = (deg * Math.PI) / 180;
  return {
    x: cx - Math.cos(rad) * radius,
    y: zone === 'A' ? cy + Math.sin(rad) * radius : cy - Math.sin(rad) * radius,
  };
}

function isCameraPositionClear(
  x: number,
  y: number,
  zone: CameraZoneSide,
  placed: readonly { x: number; y: number }[],
  minSep: number,
  cx: number,
  cy: number,
  viewBoxWidth: number,
  viewBoxHeight: number
): boolean {
  if (
    x < VIEWBOX_PAD ||
    x > viewBoxWidth - VIEWBOX_PAD ||
    y < VIEWBOX_PAD ||
    y > viewBoxHeight - VIEWBOX_PAD
  ) {
    return false;
  }
  if (zone === 'A' && y < cy + AXIS_MARGIN_Y) return false;
  if (zone === 'B' && y > cy - AXIS_MARGIN_Y) return false;
  for (const prev of placed) {
    if (Math.hypot(prev.x - x, prev.y - y) < minSep) return false;
  }
  return true;
}

function getInitials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '?';
  if (parts.length === 1) return parts[0]!.slice(0, 2).toUpperCase();
  return (parts[0]![0]! + parts[parts.length - 1]![0]!).toUpperCase();
}

export function computeFloorplanGeometry(
  floorplan: ContinuityFloorplan,
  shots: readonly Shot[]
): FloorplanGeometry {
  const viewBoxWidth = 420 as const;
  const viewBoxHeight = 260 as const;
  const cx = 210 as const;
  const cy = 130 as const;
  const stageRadius = 96 as const;
  const lineOfActionDeg = clamp(floorplan.lineOfActionDeg ?? 0, 0, 179);
  const safeZoneSide: CameraZoneSide = floorplan.cameraZoneSide ?? 'A';

  // Subjects along axis
  const entries = Object.values(floorplan.subjectPositions ?? {});
  const sideCounts = new Map<FrameSide, number>();
  const subjects: FloorplanSubjectNode[] = entries.map((sub) => {
    const seen = sideCounts.get(sub.frameSide) ?? 0;
    sideCounts.set(sub.frameSide, seen + 1);

    let baseX = cx;
    if (sub.frameSide === 'offscreen-left') baseX = cx - 80;
    else if (sub.frameSide === 'left') baseX = cx - 44;
    else if (sub.frameSide === 'right') baseX = cx + 44;
    else if (sub.frameSide === 'offscreen-right') baseX = cx + 80;

    const nudgeY = seen === 0 ? 0 : seen % 2 === 1 ? -14 * Math.ceil(seen / 2) : 14 * (seen / 2);
    let eyelineDx = 0;
    let eyelineDy = 0;
    switch (sub.eyeline) {
      case 'L->R':
      case 'off-camera-right':
        eyelineDx = 1;
        break;
      case 'R->L':
      case 'off-camera-left':
        eyelineDx = -1;
        break;
      case 'camera':
        eyelineDy = safeZoneSide === 'A' ? 1 : -1;
        break;
      case 'up':
        eyelineDy = -1;
        break;
      case 'down':
        eyelineDy = 1;
        break;
    }

    return {
      characterId: sub.characterId,
      characterName: sub.characterName,
      initials: getInitials(sub.characterName),
      frameSide: sub.frameSide,
      eyeline: sub.eyeline,
      x: baseX,
      y: cy + nudgeY,
      isOffscreen:
        sub.frameSide === 'offscreen-left' || sub.frameSide === 'offscreen-right',
      eyelineDx,
      eyelineDy,
    };
  });

  // Sort shots by orderIndex
  const orderedShots = [...shots].sort((a, b) => a.orderIndex - b.orderIndex);
  const cameras: FloorplanCameraNode[] = [];
  let violationCount = 0;
  let warningCount = 0;

  orderedShots.forEach((shot, idx) => {
    const rawAz = Number.isFinite(shot.cameraAzimuthDeg) ? shot.cameraAzimuthDeg : 90;
    const modAz = ((rawAz % 180) + 180) % 180;
    const baseDeg = clamp(modAz === 0 ? 90 : modAz, 15, 165);

    let chosen: { x: number; y: number } | null = null;
    outer: for (const dDeg of CAMERA_ANGLE_OFFSETS_DEG) {
      const deg = clamp(baseDeg + dDeg, 12, 168);
      for (const rCam of CAMERA_RADIAL_RINGS) {
        const pt = polarToCameraXY(deg, rCam, shot.cameraZoneSide, cx, cy);
        if (
          isCameraPositionClear(
            pt.x,
            pt.y,
            shot.cameraZoneSide,
            cameras,
            TARGET_PIN_SEPARATION,
            cx,
            cy,
            viewBoxWidth,
            viewBoxHeight
          )
        ) {
          chosen = pt;
          break outer;
        }
      }
    }

    if (!chosen) {
      let best: { x: number; y: number } | null = null;
      let bestScore = Infinity;
      for (const rCam of [44, 74, 104, 114]) {
        for (let deg = 12; deg <= 168; deg += 4) {
          const pt = polarToCameraXY(deg, rCam, shot.cameraZoneSide, cx, cy);
          if (
            isCameraPositionClear(
              pt.x,
              pt.y,
              shot.cameraZoneSide,
              cameras,
              TARGET_PIN_SEPARATION,
              cx,
              cy,
              viewBoxWidth,
              viewBoxHeight
            )
          ) {
            const score = Math.abs(deg - baseDeg) + Math.abs(rCam - 74) * 0.6;
            if (score < bestScore) {
              bestScore = score;
              best = pt;
            }
          }
        }
      }
      chosen = best ?? polarToCameraXY(baseDeg, 74, shot.cameraZoneSide, cx, cy);
    }

    const x = chosen.x;
    const y = chosen.y;
    const aimAngleDeg = (Math.atan2(cy - y, cx - x) * 180) / Math.PI;
    const isIntentionalCross = Boolean(
      shot.cameraCrossesAxis || shot.continuity?.intentionalAxisCross
    );
    const isNeutralBridge = Boolean(
      shot.isNeutralAxisBridge ||
        shot.coverageRole === 'insert' ||
        shot.coverageRole === 'cutaway' ||
        shot.coverageRole === 'establishing'
    );
    const hasAxisLint = (shot.lintResults ?? []).some(
      (l) => l.ruleId === 'AXIS_180_VIOLATION' || l.ruleId === 'EYELINE_FLIP'
    );
    const isAxisViolation =
      hasAxisLint ||
      (shot.cameraZoneSide !== safeZoneSide && !isIntentionalCross && !isNeutralBridge);

    let isJumpCutWarning = false;
    if (idx > 0) {
      const prev = orderedShots[idx - 1]!;
      const azDiff = Math.abs(
        (shot.cameraAzimuthDeg ?? 90) - (prev.cameraAzimuthDeg ?? 90)
      );
      const sizeDiff = Math.abs(
        SHOT_SIZE_RANK[shot.shotSize] - SHOT_SIZE_RANK[prev.shotSize]
      );
      if (azDiff < 30 && sizeDiff < 2 && !shot.continuity?.intentionalJumpCut) {
        isJumpCutWarning = true;
      }
    }

    if (isAxisViolation) violationCount += 1;
    if (isJumpCutWarning) warningCount += 1;

    cameras.push({
      shotId: shot.shotId,
      shotCode: shot.shotCode,
      shotSize: shot.shotSize,
      coverageRole: shot.coverageRole,
      cameraZoneSide: shot.cameraZoneSide,
      cameraAzimuthDeg: rawAz,
      x,
      y,
      aimAngleDeg,
      fovHalfDeg: FOV_HALF_BY_SIZE[shot.shotSize] ?? 18,
      isAxisViolation,
      isJumpCutWarning,
      isIntentionalCross,
      isNeutralBridge,
    });
  });

  // Iterative pairwise repulsion safety pass to guarantee non-overlapping clickable pins
  for (let iter = 0; iter < 50; iter++) {
    let moved = false;
    for (let i = 0; i < cameras.length; i++) {
      for (let j = i + 1; j < cameras.length; j++) {
        const a = cameras[i]!;
        const b = cameras[j]!;
        let dx = b.x - a.x;
        let dy = b.y - a.y;
        let dist = Math.hypot(dx, dy);
        if (dist < TARGET_PIN_SEPARATION) {
          if (dist < 0.001) {
            dx = 1;
            dy = 0;
            dist = 1;
          }
          const push = (TARGET_PIN_SEPARATION - dist) / 2 + 0.25;
          const ux = dx / dist;
          const uy = dy / dist;
          a.x = clamp(a.x - ux * push, VIEWBOX_PAD, viewBoxWidth - VIEWBOX_PAD);
          a.y =
            a.cameraZoneSide === 'A'
              ? clamp(a.y - uy * push, cy + AXIS_MARGIN_Y, viewBoxHeight - VIEWBOX_PAD)
              : clamp(a.y - uy * push, VIEWBOX_PAD, cy - AXIS_MARGIN_Y);
          b.x = clamp(b.x + ux * push, VIEWBOX_PAD, viewBoxWidth - VIEWBOX_PAD);
          b.y =
            b.cameraZoneSide === 'A'
              ? clamp(b.y + uy * push, cy + AXIS_MARGIN_Y, viewBoxHeight - VIEWBOX_PAD)
              : clamp(b.y + uy * push, VIEWBOX_PAD, cy - AXIS_MARGIN_Y);
          moved = true;
        }
      }
    }
    if (!moved) break;
  }

  for (const cam of cameras) {
    cam.aimAngleDeg = (Math.atan2(cy - cam.y, cx - cam.x) * 180) / Math.PI;
  }

  const keyLightMap: Record<
    ContinuityFloorplan['keyLightDirection'],
    { x: number; y: number; label: string }
  > = {
    'screen-left': { x: 38, y: 130, label: 'Key L' },
    'screen-right': { x: 382, y: 130, label: 'Key R' },
    overhead: { x: 210, y: 20, label: 'Overhead' },
    backlight: { x: 210, y: 26, label: 'Backlight' },
    'front-soft': { x: 210, y: 242, label: 'Front' },
    'practical-mixed': { x: 374, y: 38, label: 'Practical' },
  };
  const keyLightPos = keyLightMap[floorplan.keyLightDirection ?? 'screen-left'];

  return {
    viewBoxWidth,
    viewBoxHeight,
    cx,
    cy,
    stageRadius,
    lineOfActionDeg,
    safeZoneSide,
    subjects,
    cameras,
    keyLightPos,
    violationCount,
    warningCount,
  };
}

export interface ContinuityFloorplanSvgProps {
  floorplan: ContinuityFloorplan;
  shots: readonly Shot[];
  selectedShotId?: string | null;
  onSelectShot?: (shotId: string) => void;
}

export const ContinuityFloorplanSvg: React.FC<ContinuityFloorplanSvgProps> = ({
  floorplan,
  shots,
  selectedShotId,
  onSelectShot,
}) => {
  const geom = computeFloorplanGeometry(floorplan, shots);
  const zoneAIsSafe = geom.safeZoneSide === 'A';

  return (
    <div className="stack-sm" style={{ width: '100%', maxWidth: '100%', overflow: 'hidden' }}>
      <div className="pill-row">
        <span className="badge badge-emerald">Safe Zone: {geom.safeZoneSide}</span>
        <span className="badge">Axis: {geom.lineOfActionDeg}°</span>
        <span className="badge badge-amber">Key: {floorplan.keyLightDirection}</span>
        {geom.violationCount > 0 ? (
          <span className="badge badge-rose">
            180° Violations: {geom.violationCount}
          </span>
        ) : (
          <span className="badge badge-emerald">180° Axis Clean</span>
        )}
        {geom.warningCount > 0 && (
          <span className="badge badge-amber">
            30° Cut Warnings: {geom.warningCount}
          </span>
        )}
      </div>

      <div
        style={{
          width: '100%',
          maxWidth: '100%',
          overflow: 'hidden',
          borderRadius: 'var(--radius-sm)',
          border: '1px solid var(--border-subtle)',
          background: '#0a0d14',
        }}
      >
        <svg
          viewBox={`0 0 ${geom.viewBoxWidth} ${geom.viewBoxHeight}`}
          role="group"
          aria-label="180-degree continuity floorplan"
          className="responsive-svg"
          style={{ width: '100%', maxWidth: '100%', height: 'auto', display: 'block' }}
        >
          {/* Key Light Badge */}
          <g>
            <circle
              cx={geom.keyLightPos.x}
              cy={geom.keyLightPos.y}
              r={11}
              fill="rgba(245, 158, 11, 0.22)"
              stroke="#f59e0b"
              strokeWidth={1.5}
            />
            <text
              x={geom.keyLightPos.x}
              y={geom.keyLightPos.y + 3}
              textAnchor="middle"
              fontSize="8"
              fontWeight="700"
              fill="#fbbf24"
            >
              ☀
            </text>
            <text
              x={geom.keyLightPos.x}
              y={geom.keyLightPos.y + 22}
              textAnchor="middle"
              fontSize="8"
              fill="#b4c0d9"
            >
              {geom.keyLightPos.label}
            </text>
          </g>

          <g transform={`rotate(${geom.lineOfActionDeg}, ${geom.cx}, ${geom.cy})`}>
            {/* Zone B (top semicircle) */}
            <path
              d="M 114,130 A 96,96 0 0 1 306,130 Z"
              fill={zoneAIsSafe ? 'rgba(251, 113, 133, 0.11)' : 'rgba(52, 211, 153, 0.12)'}
              stroke={zoneAIsSafe ? '#fb7185' : '#34d399'}
              strokeWidth={1.25}
              strokeDasharray={zoneAIsSafe ? '4 4' : undefined}
            />
            {/* Zone A (bottom semicircle) */}
            <path
              d="M 114,130 A 96,96 0 0 0 306,130 Z"
              fill={zoneAIsSafe ? 'rgba(52, 211, 153, 0.12)' : 'rgba(251, 113, 133, 0.11)'}
              stroke={zoneAIsSafe ? '#34d399' : '#fb7185'}
              strokeWidth={1.25}
              strokeDasharray={zoneAIsSafe ? undefined : '4 4'}
            />

            {/* Zone Labels */}
            <text x={geom.cx} y={geom.cy - 76} textAnchor="middle" fontSize="9" fill="#8b98b5">
              ZONE B {zoneAIsSafe ? '(CROSS)' : '(SAFE)'}
            </text>
            <text x={geom.cx} y={geom.cy + 85} textAnchor="middle" fontSize="9" fill="#8b98b5">
              ZONE A {zoneAIsSafe ? '(SAFE)' : '(CROSS)'}
            </text>

            {/* 180-degree Axis of Action */}
            <line
              x1={geom.cx - 118}
              y1={geom.cy}
              x2={geom.cx + 118}
              y2={geom.cy}
              stroke="#22d3ee"
              strokeWidth={2}
              strokeDasharray="6 4"
            />

            {/* Subjects & Eyelines */}
            {geom.subjects.map((sub) => (
              <g key={sub.characterId}>
                <line
                  x1={sub.x}
                  y1={sub.y}
                  x2={sub.x + sub.eyelineDx * 24}
                  y2={sub.y + sub.eyelineDy * 24}
                  stroke="#fbbf24"
                  strokeWidth={1.8}
                />
                <circle
                  cx={sub.x}
                  cy={sub.y}
                  r={13}
                  fill={sub.isOffscreen ? '#1e293b' : '#1b2130'}
                  stroke="#f59e0b"
                  strokeWidth={1.6}
                  strokeDasharray={sub.isOffscreen ? '3 2' : undefined}
                />
                <text
                  x={sub.x}
                  y={sub.y + 3.5}
                  textAnchor="middle"
                  fontSize="9"
                  fontWeight="700"
                  fill="#f1f5f9"
                >
                  {sub.initials}
                </text>
              </g>
            ))}

            {/* Decorative FOV Cones Layer (non-interactive) */}
            <g aria-hidden="true" style={{ pointerEvents: 'none' }}>
              {geom.cameras.map((cam) => {
                const selected = cam.shotId === selectedShotId;
                const coneLen = 34;
                const a1 = ((cam.aimAngleDeg - cam.fovHalfDeg) * Math.PI) / 180;
                const a2 = ((cam.aimAngleDeg + cam.fovHalfDeg) * Math.PI) / 180;
                const x1 = cam.x + Math.cos(a1) * coneLen;
                const y1 = cam.y + Math.sin(a1) * coneLen;
                const x2 = cam.x + Math.cos(a2) * coneLen;
                const y2 = cam.y + Math.sin(a2) * coneLen;
                return (
                  <polygon
                    key={`fov-${cam.shotId}`}
                    points={`${cam.x},${cam.y} ${x1},${y1} ${x2},${y2}`}
                    pointerEvents="none"
                    fill={
                      cam.isAxisViolation
                        ? 'rgba(251, 113, 133, 0.28)'
                        : selected
                          ? 'rgba(34, 211, 238, 0.3)'
                          : 'rgba(52, 211, 153, 0.2)'
                    }
                  />
                );
              })}
            </g>

            {/* Interactive Camera Pins Layer */}
            {geom.cameras.map((cam) => {
              const selected = cam.shotId === selectedShotId;
              const strokeColor = selected
                ? '#22d3ee'
                : cam.isAxisViolation
                  ? '#fb7185'
                  : cam.isJumpCutWarning
                    ? '#f59e0b'
                    : '#34d399';

              return (
                <g
                  key={cam.shotId}
                  role="button"
                  tabIndex={0}
                  data-shot-id={cam.shotId}
                  data-zone={cam.cameraZoneSide}
                  data-violation={cam.isAxisViolation ? 'true' : 'false'}
                  aria-label={`Camera ${cam.shotCode} (${cam.shotSize})`}
                  aria-pressed={selected}
                  style={{ cursor: 'pointer' }}
                  onClick={() => onSelectShot?.(cam.shotId)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      onSelectShot?.(cam.shotId);
                    }
                  }}
                >
                  <circle
                    cx={cam.x}
                    cy={cam.y}
                    r={CAMERA_PIN_RADIUS}
                    fill="#131722"
                    stroke={strokeColor}
                    strokeWidth={selected ? 2.5 : 1.7}
                  />
                  <text
                    x={cam.x}
                    y={cam.y + 3.5}
                    textAnchor="middle"
                    fontSize="8.5"
                    fontWeight="700"
                    fill="#f1f5f9"
                    pointerEvents="none"
                  >
                    {cam.shotCode}
                  </text>
                </g>
              );
            })}

            {/* Decorative Violation Badges Layer (non-interactive) */}
            <g aria-hidden="true" style={{ pointerEvents: 'none' }}>
              {geom.cameras
                .filter((cam) => cam.isAxisViolation)
                .map((cam) => (
                  <text
                    key={`warn-${cam.shotId}`}
                    x={cam.x + 12}
                    y={cam.y - 8}
                    fontSize="10"
                    fontWeight="800"
                    fill="#fb7185"
                    pointerEvents="none"
                  >
                    !
                  </text>
                ))}
            </g>
          </g>
        </svg>
      </div>

      {/* Accessible Legend & Mobile Touch Shot Chips */}
      <div className="muted" style={{ fontSize: 12 }}>
        <strong>Axis:</strong> {floorplan.axisOfAction || 'Default 180° line'} ·{' '}
        <strong>Lighting:</strong> {floorplan.lightingLock || 'Matched key'}
      </div>

      {geom.cameras.length > 0 && (
        <div className="pill-row">
          {geom.cameras.map((cam) => (
            <button
              key={cam.shotId}
              type="button"
              className={`btn btn-sm ${cam.shotId === selectedShotId ? 'btn-active' : ''}`}
              onClick={() => onSelectShot?.(cam.shotId)}
            >
              {cam.shotCode} · {cam.shotSize}
              {cam.isAxisViolation ? ' ⚠' : ''}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};
