import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreenplayProject, Shot } from '@seedance/core';
import { studioApi } from '../api/client';
import { ContextInspector } from '../components/ContextInspector';
import { ShotListView } from './ShotListView';

function makeShot(overrides: Partial<Shot> = {}): Shot {
  return {
    shotId: 'shot_1',
    sceneId: 'sc_1',
    shotCode: '1A',
    orderIndex: 0,
    description: 'Maya enters the rain-slicked alley.',
    coverageRole: 'master',
    shotSize: 'WS',
    cameraAngle: 'eye_level',
    cameraAzimuthDeg: 90,
    cameraZoneSide: 'A',
    cameraMovement: 'static',
    lensSpec: '35mm f/2.8',
    durationSec: 5,
    seedanceTaskMode: 't2v',
    draftMode: false,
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
    ...overrides,
  };
}

function makeProject(overrides: Partial<ScreenplayProject> = {}): ScreenplayProject {
  const now = new Date().toISOString();
  return {
    id: 'proj_shot_test',
    title: 'Shot List Test',
    createdAt: now,
    updatedAt: now,
    formatSource: 'fountain',
    rawScreenplay: 'INT. ALLEY - NIGHT',
    targetModelProfile: 'dreamina-seedance-2-5-260628',
    globalStyle: {
      aspectRatio: '16:9',
      fps: 24,
      resolution: '1080p',
      colorGrade: 'natural',
      lensPackage: '35mm',
      filmTexture: '35mm grain',
      audioMode: 'native_full',
    },
    visualBible: {
      characters: [],
      locations: [],
      props: [],
      audioMotifs: [],
    },
    scenes: [],
    shots: [makeShot()],
    spottingSheet: [],
    assets: [],
    dawConnectors: [],
    chatHistory: [],
    activeWorkflowIds: [],
    revision: 1,
    ...overrides,
  };
}

describe('ShotListView & ContextInspector remediation checks', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('wires Locked (Adaptive) and Unlocked (Omni R2V) buttons to seedanceTaskMode and strips stale apiPayload', async () => {
    const project = makeProject({
      targetModelProfile: 'dreamina-seedance-2-5-260628',
      shots: [makeShot({ shotId: 'shot_1', seedanceTaskMode: 't2v' })],
    });
    const onProjectUpdated = vi.fn();

    const patchSpy = vi
      .spyOn(studioApi, 'patchProject')
      .mockImplementation(async (_id, patch) => ({
        project: {
          ...project,
          ...(patch.shots ? { shots: patch.shots } : {}),
          revision: project.revision + 1,
        },
      }));

    const { rerender } = render(
      <ShotListView
        project={project}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={onProjectUpdated}
        onSendShotToMediaLab={vi.fn()}
      />
    );

    const lockedBtn = screen.getByRole('button', { name: 'Locked (Adaptive)' });
    const unlockedBtn = screen.getByRole('button', { name: 'Unlocked (Omni R2V)' });

    expect(lockedBtn).not.toBeDisabled();
    expect(unlockedBtn).not.toBeDisabled();
    expect(lockedBtn).toHaveAttribute('aria-pressed', 'false');
    expect(unlockedBtn).toHaveAttribute('aria-pressed', 'true');

    // Click Locked (Adaptive) -> persists first_frame_i2v and strips apiPayload
    fireEvent.click(lockedBtn);
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    const firstCallPatch = patchSpy.mock.calls[0]![1];
    expect(firstCallPatch.shots?.[0]?.seedanceTaskMode).toBe('first_frame_i2v');
    expect(firstCallPatch.shots?.[0]?.apiPayload).toBeUndefined();
    expect(onProjectUpdated).toHaveBeenCalledTimes(1);

    // Rerender with updated locked shot -> Locked active, clicking Unlocked persists omni_r2v
    const lockedProject = makeProject({
      targetModelProfile: 'dreamina-seedance-2-5-260628',
      shots: [makeShot({ shotId: 'shot_1', seedanceTaskMode: 'first_frame_i2v' })],
    });
    rerender(
      <ShotListView
        project={lockedProject}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={onProjectUpdated}
        onSendShotToMediaLab={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: 'Locked (Adaptive)' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
    expect(screen.getByRole('button', { name: 'Unlocked (Omni R2V)' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Unlocked (Omni R2V)' }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    const secondCallPatch = patchSpy.mock.calls[1]![1];
    expect(secondCallPatch.shots?.[0]?.seedanceTaskMode).toBe('omni_r2v');
    expect(secondCallPatch.shots?.[0]?.apiPayload).toBeUndefined();

    // Seedance 2.0 disables Locked/Unlocked toggle buttons
    const v20Project = makeProject({
      targetModelProfile: 'dreamina-seedance-2-0-260128',
      shots: [makeShot({ shotId: 'shot_1', seedanceTaskMode: 't2v' })],
    });
    rerender(
      <ShotListView
        project={v20Project}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={onProjectUpdated}
        onSendShotToMediaLab={vi.fn()}
      />
    );
    expect(screen.getByRole('button', { name: 'Locked (Adaptive)' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Unlocked (Omni R2V)' })).toBeDisabled();
  });

  it('toggles Draft Mode optimistically with rollback on error and auto-clears draftMode when switching to 2.0/2.5 Flash', async () => {
    const project = makeProject({
      targetModelProfile: 'dreamina-seedance-2-5-260628',
      shots: [makeShot({ shotId: 'shot_1', draftMode: false })],
    });

    let rejectPatch!: (err: Error) => void;
    const pendingPromise = new Promise<{ project: ScreenplayProject }>((_resolve, reject) => {
      rejectPatch = reject;
    });

    const patchSpy = vi.spyOn(studioApi, 'patchProject').mockReturnValueOnce(pendingPromise);

    const { rerender } = render(
      <ShotListView
        project={project}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={vi.fn()}
        onSendShotToMediaLab={vi.fn()}
      />
    );

    const draftCheckbox = screen.getByRole('checkbox', {
      name: /Draft Mode 480p/i,
    }) as HTMLInputElement;
    expect(draftCheckbox.checked).toBe(false);

    // Flips synchronously before patchProject resolves
    fireEvent.click(draftCheckbox);
    expect(draftCheckbox.checked).toBe(true);

    // Rejecting rolls checkbox back and shows alert
    rejectPatch(new Error('Network failure'));
    await waitFor(() => expect(draftCheckbox.checked).toBe(false));
    expect(screen.getByRole('alert')).toHaveTextContent('Network failure');

    // Switching model to 2.5 Flash while a shot has draftMode: true auto-clears draftMode
    const draftEnabledProject = makeProject({
      targetModelProfile: 'dreamina-seedance-2-5-260628',
      shots: [makeShot({ shotId: 'shot_1', draftMode: true, draftTaskId: 'draft_123' })],
    });
    patchSpy.mockResolvedValueOnce({
      project: {
        ...draftEnabledProject,
        targetModelProfile: 'dreamina-seedance-2-5-flash-261115',
        shots: [makeShot({ shotId: 'shot_1', draftMode: false })],
      },
    });

    rerender(
      <ShotListView
        project={draftEnabledProject}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={vi.fn()}
        onSendShotToMediaLab={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText('Target Seedance model profile'), {
      target: { value: 'dreamina-seedance-2-5-flash-261115' },
    });

    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(2));
    const switchPayload = patchSpy.mock.calls[1]![1];
    expect(switchPayload.targetModelProfile).toBe('dreamina-seedance-2-5-flash-261115');
    expect(switchPayload.shots?.[0]?.draftMode).toBe(false);
    expect(switchPayload.shots?.[0]?.draftTaskId).toBeUndefined();
    expect(switchPayload.shots?.[0]?.apiPayload).toBeUndefined();
  });

  it('clears stale validateByShot errors when Compile Prompt returns a passing lintResult', async () => {
    const project = makeProject();

    vi.spyOn(studioApi, 'validateShot').mockResolvedValueOnce({
      valid: false,
      modelId: 'dreamina-seedance-2-5-260628',
      providerId: 'seedance-ark',
      errors: [
        {
          ruleId: 'TEST_STALE_ERR',
          severity: 'error',
          message: 'Stale error before compile',
          remediation: 'Recompile shot prompt',
          autoFixable: false,
        },
      ],
      warnings: [],
      autoFixes: [],
      continuityIssues: [],
    });

    vi.spyOn(studioApi, 'compileShot').mockResolvedValueOnce({
      shotId: 'shot_1',
      modelProfileId: 'dreamina-seedance-2-5-260628',
      compiledPrompt: '[0-5s] Maya enters. End state: Maya stops.',
      layers: {},
      apiPayload: {
        model: 'dreamina-seedance-2-5-260628',
        content: [{ type: 'text', text: '[0-5s] Maya enters.' }],
        ratio: '16:9',
        duration: 5,
        resolution: '1080p',
        output_format: 'mp4',
        generate_audio: true,
      },
      mediaRequest: {
        providerId: 'seedance-ark',
        kind: 'video',
        prompt: '[0-5s] Maya enters. End state: Maya stops.',
        aspectRatio: '16:9',
        resolution: '1080p',
        durationSec: 5,
        fps: 24,
        generateAudio: true,
        references: [],
      },
      lintResult: {
        providerId: 'seedance-ark',
        modelId: 'dreamina-seedance-2-5-260628',
        valid: true,
        errorCount: 0,
        warningCount: 0,
        infoCount: 0,
        issues: [],
      },
      costEstimate: {
        modelId: 'dreamina-seedance-2-5-260628',
        width: 1920,
        height: 1080,
        fps: 24,
        outputDurationSec: 5,
        billedTokens: 100000,
        estimatedUsd: 0.25,
      },
    });
    vi.spyOn(studioApi, 'getProject').mockResolvedValueOnce({ project });

    render(
      <ShotListView
        project={project}
        selectedShotId="shot_1"
        onSelectShot={vi.fn()}
        onProjectUpdated={vi.fn()}
        onSendShotToMediaLab={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Validate Shot' }));
    await waitFor(() => expect(screen.getByText('TEST_STALE_ERR')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Compile Prompt' }));
    await waitFor(() => expect(screen.getByText('Pre-Flight PASS')).toBeInTheDocument());
    expect(screen.queryByText('TEST_STALE_ERR')).not.toBeInTheDocument();
  });

  it('guards ContextInspector Draft Mode on Seedance 2.0/2.5 Flash and syncs all mirrored shot fields', async () => {
    const shot = makeShot({
      shotId: 'shot_1',
      shotSize: 'WS',
      lensSpec: '35mm f/2.8',
      draftMode: true,
    });
    const projectV20 = makeProject({
      targetModelProfile: 'dreamina-seedance-2-0-260128',
      shots: [shot],
    });

    const patchSpy = vi.spyOn(studioApi, 'patchProject').mockResolvedValue({
      project: projectV20,
    });

    const { rerender } = render(
      <ContextInspector
        project={projectV20}
        selectedShot={shot}
        selectedClip={null}
        selectedAsset={null}
        onProjectUpdated={vi.fn()}
        onTimelineEdited={vi.fn()}
      />
    );

    const draftCheckbox = screen.getByRole('checkbox', {
      name: /Seedance 2\.5 Draft Mode/i,
    }) as HTMLInputElement;
    expect(draftCheckbox).toBeDisabled();
    expect(draftCheckbox.checked).toBe(false);

    fireEvent.click(screen.getByRole('button', { name: 'Save Shot Properties' }));
    await waitFor(() => expect(patchSpy).toHaveBeenCalledTimes(1));
    expect(patchSpy.mock.calls[0]![1].shots?.[0]?.draftMode).toBe(false);
    expect(patchSpy.mock.calls[0]![1].shots?.[0]?.apiPayload).toBeUndefined();

    // Re-render with updated shotSize & lensSpec on same shotId -> inputs stay synced
    const updatedShot = makeShot({
      shotId: 'shot_1',
      shotSize: 'CU',
      lensSpec: '85mm f/1.4',
      draftMode: false,
    });
    rerender(
      <ContextInspector
        project={{ ...projectV20, shots: [updatedShot] }}
        selectedShot={updatedShot}
        selectedClip={null}
        selectedAsset={null}
        onProjectUpdated={vi.fn()}
        onTimelineEdited={vi.fn()}
      />
    );

    expect(screen.getByDisplayValue('85mm f/1.4')).toBeInTheDocument();
    expect(screen.getByDisplayValue('CU')).toBeInTheDocument();
  });
});
