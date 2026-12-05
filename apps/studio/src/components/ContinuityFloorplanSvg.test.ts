import { describe, expect, it } from 'vitest';
import type { ContinuityFloorplan, Shot } from '@seedance/core';
import {
  computeFloorplanGeometry,
  MIN_CAMERA_PIN_SEPARATION,
} from './ContinuityFloorplanSvg';

const baseFloorplan: ContinuityFloorplan = {
  sceneId: 'sc_1',
  lineOfActionDeg: 0,
  cameraZoneSide: 'A',
  axisOfAction: 'Maya (L) <-> Kenji (R)',
  subjectPositions: {
    maya: {
      characterId: 'maya',
      characterName: 'Maya Lin',
      frameSide: 'left',
      eyeline: 'L->R',
    },
    kenji: {
      characterId: 'kenji',
      characterName: 'Kenji Sato',
      frameSide: 'right',
      eyeline: 'R->L',
    },
  },
  lightingLock: 'Cyan neon screen-left key',
  keyLightDirection: 'screen-left',
};

function makeShot(partial: Partial<Shot> & { shotId: string; shotCode: string }): Shot {
  return {
    sceneId: 'sc_1',
    orderIndex: 0,
    description: 'Test shot',
    coverageRole: 'master',
    shotSize: 'WS',
    cameraAngle: 'eye_level',
    cameraAzimuthDeg: 90,
    cameraZoneSide: 'A',
    cameraMovement: 'static',
    lensSpec: '35mm',
    durationSec: 5,
    seedanceTaskMode: 't2v',
    continuity: {
      framePositions: [],
      startState: '',
      endState: '',
      wardrobeStateMap: {},
    },
    multimodalRefs: [],
    timedBeats: [],
    compiledPrompt: '',
    lintResults: [],
    takes: [],
    ...partial,
  };
}

describe('180-degree Continuity Floorplan Geometry', () => {
  it('places subjects on distinct frame sides and flags zero violations when all cameras stay in Zone A', () => {
    const shots = [
      makeShot({ shotId: 's1', shotCode: '1A', orderIndex: 0, cameraAzimuthDeg: 90, shotSize: 'WS' }),
      makeShot({ shotId: 's2', shotCode: '1B', orderIndex: 1, cameraAzimuthDeg: 45, shotSize: 'MCU' }),
    ];

    const geom = computeFloorplanGeometry(baseFloorplan, shots);
    expect(geom.violationCount).toBe(0);
    expect(geom.warningCount).toBe(0);
    expect(geom.subjects).toHaveLength(2);
    expect(geom.subjects[0]!.x).toBeLessThan(geom.subjects[1]!.x);
    expect(geom.cameras).toHaveLength(2);
    expect(geom.cameras.every((c) => !c.isAxisViolation)).toBe(true);
  });

  it('flags 180-degree axis violation for unauthorized Zone B camera and 30-degree jump-cut warning', () => {
    const shots = [
      makeShot({ shotId: 's1', shotCode: '1A', orderIndex: 0, cameraAzimuthDeg: 60, shotSize: 'MS', cameraZoneSide: 'A' }),
      makeShot({ shotId: 's2', shotCode: '1B', orderIndex: 1, cameraAzimuthDeg: 70, shotSize: 'MS', cameraZoneSide: 'B' }),
      makeShot({ shotId: 's3', shotCode: '1C', orderIndex: 2, cameraAzimuthDeg: 130, shotSize: 'CU', cameraZoneSide: 'B', isNeutralAxisBridge: true }),
    ];

    const geom = computeFloorplanGeometry(baseFloorplan, shots);
    expect(geom.cameras[0]!.isAxisViolation).toBe(false);
    expect(geom.cameras[1]!.isAxisViolation).toBe(true);
    expect(geom.cameras[1]!.isJumpCutWarning).toBe(true);
    expect(geom.cameras[2]!.isAxisViolation).toBe(false);
    expect(geom.violationCount).toBe(1);
    expect(geom.warningCount).toBe(1);
  });

  it('separates NEON RAIN Scene 1 overlapping 50-degree cameras (1B and 1D) by at least MIN_CAMERA_PIN_SEPARATION', () => {
    const shots = [
      makeShot({ shotId: 's1', shotCode: '1A', orderIndex: 0, cameraAzimuthDeg: 90, shotSize: 'WS', cameraZoneSide: 'A' }),
      makeShot({ shotId: 's2', shotCode: '1B', orderIndex: 1, cameraAzimuthDeg: 50, shotSize: 'MCU', cameraZoneSide: 'A' }),
      makeShot({ shotId: 's3', shotCode: '1C', orderIndex: 2, cameraAzimuthDeg: 130, shotSize: 'MCU', cameraZoneSide: 'A' }),
      makeShot({ shotId: 's4', shotCode: '1D', orderIndex: 3, cameraAzimuthDeg: 50, shotSize: 'MCU', cameraZoneSide: 'A' }),
      makeShot({ shotId: 's5', shotCode: '1E', orderIndex: 4, cameraAzimuthDeg: 15, shotSize: 'CU', cameraZoneSide: 'A' }),
    ];

    const geom = computeFloorplanGeometry(baseFloorplan, shots);
    expect(geom.cameras).toHaveLength(5);

    for (let i = 0; i < geom.cameras.length; i++) {
      const cam = geom.cameras[i]!;
      expect(cam.x).toBeGreaterThanOrEqual(16);
      expect(cam.x).toBeLessThanOrEqual(geom.viewBoxWidth - 16);
      expect(cam.y).toBeGreaterThanOrEqual(geom.cy + 14);
      expect(cam.y).toBeLessThanOrEqual(geom.viewBoxHeight - 16);

      for (let j = i + 1; j < geom.cameras.length; j++) {
        const other = geom.cameras[j]!;
        const dist = Math.hypot(cam.x - other.x, cam.y - other.y);
        expect(dist).toBeGreaterThanOrEqual(MIN_CAMERA_PIN_SEPARATION);
      }
    }
  });

  it('guarantees >= 28 SVG units pairwise separation across tightly clustered Zone A and Zone B cameras', () => {
    const zoneAAzimuths = [50, 50, 50, 52, 48, 50, 51, 49];
    const zoneBAzimuths = [15, 15, 15, 15];
    const shots: Shot[] = [
      ...zoneAAzimuths.map((az, idx) =>
        makeShot({
          shotId: `za_${idx}`,
          shotCode: `A${idx + 1}`,
          orderIndex: idx,
          cameraAzimuthDeg: az,
          shotSize: 'MCU',
          cameraZoneSide: 'A',
        })
      ),
      ...zoneBAzimuths.map((az, idx) =>
        makeShot({
          shotId: `zb_${idx}`,
          shotCode: `B${idx + 1}`,
          orderIndex: zoneAAzimuths.length + idx,
          cameraAzimuthDeg: az,
          shotSize: 'CU',
          cameraZoneSide: 'B',
        })
      ),
    ];

    const geom = computeFloorplanGeometry(baseFloorplan, shots);
    expect(geom.cameras).toHaveLength(12);

    for (let i = 0; i < geom.cameras.length; i++) {
      const cam = geom.cameras[i]!;
      expect(cam.x).toBeGreaterThanOrEqual(16);
      expect(cam.x).toBeLessThanOrEqual(geom.viewBoxWidth - 16);
      if (cam.cameraZoneSide === 'A') {
        expect(cam.y).toBeGreaterThanOrEqual(geom.cy + 14);
        expect(cam.y).toBeLessThanOrEqual(geom.viewBoxHeight - 16);
      } else {
        expect(cam.y).toBeGreaterThanOrEqual(16);
        expect(cam.y).toBeLessThanOrEqual(geom.cy - 14);
      }

      for (let j = i + 1; j < geom.cameras.length; j++) {
        const other = geom.cameras[j]!;
        const dist = Math.hypot(cam.x - other.x, cam.y - other.y);
        expect(dist).toBeGreaterThanOrEqual(MIN_CAMERA_PIN_SEPARATION);
      }
    }
  });
});
