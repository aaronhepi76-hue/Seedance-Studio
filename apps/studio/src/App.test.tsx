import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScreenplayProject } from '@seedance/core';
import { App } from './App';

function makeMockProject(): ScreenplayProject {
  const now = new Date().toISOString();
  return {
    id: 'proj_test_1',
    title: 'Neon Rain Test',
    createdAt: now,
    updatedAt: now,
    formatSource: 'fountain',
    rawScreenplay: 'INT. CAFE - NIGHT\n\nMAYA\nHello.',
    targetModelProfile: 'dreamina-seedance-2-5-260628',
    globalStyle: {
      aspectRatio: '16:9',
      fps: 24,
      resolution: '1080p',
      colorGrade: 'natural cinematic',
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
    shots: [],
    spottingSheet: [],
    timeline: {
      id: 'tl_1',
      projectId: 'proj_test_1',
      name: 'Main Timeline',
      fps: 24,
      width: 1920,
      height: 1080,
      sampleRate: 48000,
      tracks: [
        {
          id: 'v1',
          name: 'Video 1',
          kind: 'video',
          muted: false,
          solo: false,
          locked: false,
          volumeDb: 0,
          pan: 0,
          clips: [],
        },
        {
          id: 'a_dx',
          name: 'Dialogue',
          kind: 'dialogue',
          muted: false,
          solo: false,
          locked: false,
          volumeDb: 0,
          pan: 0,
          clips: [],
        },
      ],
      markers: [],
      revision: 1,
    },
    assets: [],
    dawConnectors: [],
    chatHistory: [],
    activeWorkflowIds: [],
    revision: 1,
  };
}

describe('Seedance Director Studio App', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    window.history.replaceState({}, '', '/');
  });

  it('boots with projects, renders 3-pane shell, navigates across views, and switches Inspector & Audio Mixer', async () => {
    const project = makeMockProject();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            ffmpegAvailable: true,
            ffprobeAvailable: true,
            version: '0.1.0',
            providersReady: ['local-deterministic'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: project.id,
                title: project.title,
                targetModelProfile: project.targetModelProfile,
                formatSource: project.formatSource,
                sceneCount: 0,
                shotCount: 0,
                assetCount: 0,
                revision: 1,
                createdAt: project.createdAt,
                updatedAt: project.updatedAt,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}`)) {
        return new Response(JSON.stringify({ project }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${project.id}/chat`)) {
        return new Response(
          JSON.stringify({ projectId: project.id, messages: [], undoSnapshots: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}/daw/connectors`)) {
        return new Response(
          JSON.stringify({
            connectors: [],
            companionScripts: {
              reaperLuaUrl: '/api/projects/proj_test_1/daw/companion-scripts?script=reaper-lua',
              watchFolderMjsUrl:
                '/api/projects/proj_test_1/daw/companion-scripts?script=watch-folder-mjs',
              watchFolderShUrl:
                '/api/projects/proj_test_1/daw/companion-scripts?script=watch-folder-sh',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/workflows')) {
        return new Response(JSON.stringify({ workflows: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText(/Screenplay & Visual Bible/i)).toBeInTheDocument();
    });

    // Switch right pane to Inspector
    fireEvent.click(screen.getByRole('tab', { name: 'Inspector' }));
    expect(screen.getByText(/Project Global Style/i)).toBeInTheDocument();

    // Navigate to Audio / DAW Mixer via Desktop Nav Rail
    fireEvent.click(screen.getByRole('button', { name: /Audio \/ DAW Mixer/i }));
    await waitFor(() => {
      expect(screen.getByText(/In-Studio 5-Bus Web Audio Console/i)).toBeInTheDocument();
    });
    expect(screen.getByTestId('webmidi-status-badge')).toBeInTheDocument();

    // Navigate to Workflows
    fireEvent.click(screen.getByRole('button', { name: /Workflows/i }));
    await waitFor(() => {
      expect(screen.getByText(/Seedance Workflows & Custom Workflow Plugins/i)).toBeInTheDocument();
    });
  });

  it('M6-T1 regression: MobileBottomNav exposes Audio directly, More navigates to Platform Plugins with sub-nav without blocking backdrop, and ScreenplayView retains editor text if parse omits rawScreenplay', async () => {
    const project = makeMockProject();

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            ffmpegAvailable: true,
            ffprobeAvailable: true,
            version: '0.1.0',
            providersReady: ['local-deterministic'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: project.id,
                title: project.title,
                targetModelProfile: project.targetModelProfile,
                formatSource: project.formatSource,
                sceneCount: 0,
                shotCount: 0,
                assetCount: 0,
                revision: 1,
                createdAt: project.createdAt,
                updatedAt: project.updatedAt,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}`)) {
        return new Response(JSON.stringify({ project }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${project.id}/screenplay/parse`)) {
        const sanitizedProject = { ...project };
        delete (sanitizedProject as { rawScreenplay?: string }).rawScreenplay;
        return new Response(
          JSON.stringify({
            projectId: project.id,
            format: 'fountain',
            scenes: [{ sceneId: 'sc_1', sceneNumber: '1', slugline: 'INT. CAFE - NIGHT' }],
            visualBible: { characters: [], locations: [], props: [], audioMotifs: [] },
            warnings: [],
            project: sanitizedProject,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}/chat`)) {
        return new Response(
          JSON.stringify({ projectId: project.id, messages: [], undoSnapshots: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/plugins/')) {
        return new Response(
          JSON.stringify({
            platform: 'antigravity',
            name: 'Antigravity Native Plugin',
            version: '1.0.0',
            tools: [],
            files: [],
            manifests: {},
            installSteps: [],
            endpoints: {
              baseUrl: 'http://127.0.0.1:4173',
              mcpUrl: 'http://127.0.0.1:4173/mcp',
              openapiJsonUrl: 'http://127.0.0.1:4173/api/openapi.json',
              openapiYamlUrl: 'http://127.0.0.1:4173/api/openapi.yaml',
              manifestUrl: 'http://127.0.0.1:4173/manifest.webmanifest',
            },
          }),
          {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Screenplay & Visual Bible/i)).toBeInTheDocument();
    });

    // Parsing when response omits rawScreenplay must NOT clear the textarea
    const textarea = screen.getByRole('textbox', { name: /Screenplay editor/i }) as HTMLTextAreaElement;
    expect(textarea.value).toContain('INT. CAFE - NIGHT');
    fireEvent.click(screen.getByRole('button', { name: /Parse Screenplay/i }));
    await waitFor(() => {
      expect(screen.getByText(/Parsed 1 scene\(s\)/i)).toBeInTheDocument();
    });
    expect(textarea.value).toContain('INT. CAFE - NIGHT');

    // Mobile bottom nav exposes Audio directly & More navigates to Platform Plugins + sub-nav
    const mobileNav = screen.getByRole('navigation', { name: 'Mobile navigation' });
    expect(mobileNav.textContent).toContain('Audio');
    const moreBtn = screen.getByRole('button', { name: 'More & Platform Plugins' });
    fireEvent.click(moreBtn);
    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: 'More studio workspaces' })).toBeInTheDocument();
    });
    expect(document.querySelector('.mobile-drawer-backdrop')).toBeNull();
  });

  it('M6-T1 Iter2 regression [B-1]: ScreenplayView retains parsed screenplay across Screenplay -> Shot List -> Screenplay view switch and clears on New Project', async () => {
    const project1 = makeMockProject();
    delete (project1 as { rawScreenplay?: string }).rawScreenplay;
    const project2 = {
      ...makeMockProject(),
      id: 'proj_new_2',
      title: 'Project 2',
      rawScreenplay: undefined,
    };
    const projectList = [
      {
        id: project1.id,
        title: project1.title,
        targetModelProfile: project1.targetModelProfile,
        formatSource: project1.formatSource,
        sceneCount: 0,
        shotCount: 0,
        assetCount: 0,
        revision: 1,
        createdAt: project1.createdAt,
        updatedAt: project1.updatedAt,
      },
    ];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            ffmpegAvailable: true,
            ffprobeAvailable: true,
            version: '0.1.0',
            providersReady: ['local-deterministic'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/projects') && method === 'POST') {
        projectList.push({
          id: project2.id,
          title: project2.title,
          targetModelProfile: project2.targetModelProfile,
          formatSource: project2.formatSource,
          sceneCount: 0,
          shotCount: 0,
          assetCount: 0,
          revision: 1,
          createdAt: project2.createdAt,
          updatedAt: project2.updatedAt,
        });
        return new Response(JSON.stringify({ project: project2 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/projects')) {
        return new Response(JSON.stringify({ projects: projectList }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${project1.id}`)) {
        return new Response(JSON.stringify({ project: project1 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${project2.id}`)) {
        return new Response(JSON.stringify({ project: project2 }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${project1.id}/screenplay/parse`)) {
        // Server intentionally omits rawScreenplay in /screenplay/parse response
        const sanitizedProject = { ...project1, revision: 2 };
        delete (sanitizedProject as { rawScreenplay?: string }).rawScreenplay;
        return new Response(
          JSON.stringify({
            projectId: project1.id,
            format: 'fountain',
            scenes: [{ sceneId: 'sc_1', sceneNumber: '1', slugline: 'INT. SUBMARINE - NIGHT' }],
            visualBible: { characters: [], locations: [], props: [], audioMotifs: [] },
            warnings: [],
            project: sanitizedProject,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/chat')) {
        return new Response(
          JSON.stringify({ projectId: project1.id, messages: [], undoSnapshots: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText(/Screenplay & Visual Bible/i)).toBeInTheDocument();
    });

    const script =
      'INT. SUBMARINE - NIGHT\n\n/* SECRET BONEYARD */\n\nCAPTAIN\nDive to periscope depth.';
    const textarea = screen.getByRole('textbox', {
      name: /Screenplay editor/i,
    }) as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: script } });
    expect(textarea.value).toBe(script);

    // Parse screenplay (response omits rawScreenplay)
    fireEvent.click(screen.getByRole('button', { name: /Parse Screenplay/i }));
    await waitFor(() => {
      expect(screen.getByText(/Parsed 1 scene\(s\)/i)).toBeInTheDocument();
    });
    expect(textarea.value).toBe(script);

    // Navigate away to Shot List (unmounts ScreenplayView)
    fireEvent.click(screen.getByRole('button', { name: /Shot List & Seedance/i }));
    await waitFor(() => {
      expect(screen.getByText(/Shot List & Seedance 2\.0 \/ 2\.5 Compiler/i)).toBeInTheDocument();
    });

    // Navigate back to Screenplay (remounts ScreenplayView) -> textarea MUST retain parsed script!
    fireEvent.click(screen.getByRole('button', { name: /Screenplay/i }));
    await waitFor(() => {
      expect(screen.getByText(/Screenplay & Visual Bible/i)).toBeInTheDocument();
    });
    const remountedTextarea = screen.getByRole('textbox', {
      name: /Screenplay editor/i,
    }) as HTMLTextAreaElement;
    expect(remountedTextarea.value).toBe(script);

    // Click New Project -> textarea MUST clear cleanly to ""
    fireEvent.click(screen.getByRole('button', { name: 'New project' }));
    await waitFor(() => {
      const freshTextarea = screen.getByRole('textbox', {
        name: /Screenplay editor/i,
      }) as HTMLTextAreaElement;
      expect(freshTextarea.value).toBe('');
    });
  });

  it('M6-T4 regressions [P0-2, P0-3, P0-4, P1-6]: compact viewport avoids duplicate chat composer, mobile drawer precedes studio-shell with aria-hidden, info banner clears on nav, Kimi pairing CTA is unambiguous, and ShotListView exposes Generate Shot List CTA', async () => {
    const project = makeMockProject();
    project.scenes = [
      {
        sceneId: 'sc_1',
        sceneNumber: '1',
        slugline: 'INT. CAFE - NIGHT',
        pageEighths: 4,
        estimatedDurationSec: 30,
        omitted: false,
        notes: [],
        continuityFloorplan: {
          sceneId: 'sc_1',
          axisOfAction: 'Default 180 axis',
          lineOfActionDeg: 0,
          cameraZoneSide: 'A',
          keyLightDirection: 'screen-left',
          subjectPositions: {},
          lightingLock: 'warm practical',
        },
        beats: [],
      },
    ];

    // Simulate compact phone viewport (<1024px) via window.matchMedia
    const originalMatchMedia = window.matchMedia;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query.includes('max-width: 1023px'),
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    const generatedShot = {
      shotId: 'sh_gen_1',
      sceneId: 'sc_1',
      shotCode: '1A',
      orderIndex: 0,
      description: 'Master shot of cafe',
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
      continuity: { framePositions: [], startState: '', endState: '', wardrobeStateMap: {} },
      multimodalRefs: [],
      timedBeats: [],
      compiledPrompt: '',
      lintResults: [],
      takes: [],
    };
    let generatedCalled = false;

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString();
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({
            status: 'ok',
            ffmpegAvailable: true,
            ffprobeAvailable: true,
            version: '0.1.0',
            providersReady: ['local-deterministic'],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/projects') && method === 'POST') {
        return new Response(JSON.stringify({ project }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith('/api/projects')) {
        return new Response(
          JSON.stringify({
            projects: [
              {
                id: project.id,
                title: project.title,
                targetModelProfile: project.targetModelProfile,
                formatSource: project.formatSource,
                sceneCount: 1,
                shotCount: generatedCalled ? 1 : 0,
                assetCount: 0,
                revision: 1,
                createdAt: project.createdAt,
                updatedAt: project.updatedAt,
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}/shots/generate`) && method === 'POST') {
        generatedCalled = true;
        return new Response(
          JSON.stringify({ scenes: project.scenes, shots: [generatedShot], spottingSheet: {} }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${project.id}`)) {
        return new Response(
          JSON.stringify({
            project: generatedCalled ? { ...project, shots: [generatedShot] } : project,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/chat')) {
        return new Response(
          JSON.stringify({ projectId: project.id, messages: [], undoSnapshots: [] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('/api/plugins/')) {
        return new Response(
          JSON.stringify({
            platform: 'kimi-mobile',
            name: 'Kimi K Mobile',
            version: '1.0.0',
            tools: [],
            files: [],
            manifests: {},
            installSteps: [],
            endpoints: {
              baseUrl: 'http://127.0.0.1:4173',
              mcpUrl: 'http://127.0.0.1:4173/mcp',
              openapiJsonUrl: 'http://127.0.0.1:4173/api/openapi.json',
              openapiYamlUrl: 'http://127.0.0.1:4173/api/openapi.yaml',
              manifestUrl: 'http://127.0.0.1:4173/manifest.webmanifest',
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/mobile/bridge/pair')) {
        return new Response(
          JSON.stringify({
            code: '482913',
            pairingCode: '482913',
            token: 'tok_test',
            expiresAt: new Date(Date.now() + 600_000).toISOString(),
            projectId: project.id,
            webhookUrl: 'http://127.0.0.1:4173/api/mobile/bridge/webhook',
            deepLinkUrl: 'http://127.0.0.1:4173/?pair=482913',
          }),
          { status: 201, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    try {
      render(<App />);
      await waitFor(() => {
        expect(screen.getByText(/Screenplay & Visual Bible/i)).toBeInTheDocument();
      });

      // P0-2: Desktop .studio-right is NOT mounted on compact (<1024px) viewport
      expect(document.querySelector('aside.studio-right')).toBeNull();
      expect(document.querySelectorAll('textarea[aria-label="Director chat message"]')).toHaveLength(0);

      // Trigger info banner via New Project so banner is present in <main>
      fireEvent.click(screen.getByRole('button', { name: 'New project' }));
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeInTheDocument();
      });

      // Open mobile Chat drawer
      fireEvent.click(screen.getByRole('button', { name: 'Open Director Chat' }));
      const drawer = screen.getByRole('dialog', { name: 'Director Chat Drawer' });
      expect(drawer).toBeInTheDocument();

      // Exactly 1 Director chat textarea exists (inside .mobile-drawer, never duplicated in .studio-right)
      expect(document.querySelectorAll('textarea[aria-label="Director chat message"]')).toHaveLength(1);

      // P0-3 + NOTE-REV2-2: .mobile-drawer precedes .studio-shell in DOM order and hides TopBar, studio-shell, and bottom nav from AT
      const studioShell = document.querySelector('.studio-shell')!;
      expect(drawer.compareDocumentPosition(studioShell) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(document.querySelector('.studio-topbar')?.getAttribute('aria-hidden')).toBe('true');
      expect(studioShell.getAttribute('aria-hidden')).toBe('true');
      expect(document.querySelector('.mobile-bottom-nav')?.getAttribute('aria-hidden')).toBe('true');

      // First button matching /close|dismiss/i closes the drawer (not the background banner)
      const firstClose = Array.from(document.querySelectorAll('button')).find((b) =>
        /close|dismiss|×/i.test(`${b.textContent || ''} ${b.getAttribute('aria-label') || ''}`)
      );
      expect(firstClose?.getAttribute('aria-label')).toBe('Close drawer');
      fireEvent.click(firstClose!);
      expect(document.querySelector('.mobile-drawer')).toBeNull();
      expect(document.querySelector('.studio-topbar')?.getAttribute('aria-hidden')).toBeNull();

      // Navigating via mobile nav clears transient info banner & reaches Shots view with Generate Shot List button (P1-6)
      fireEvent.click(screen.getByRole('button', { name: /Shots/i }));
      expect(screen.queryByRole('button', { name: 'Dismiss notification' })).toBeNull();
      const genBtn = await screen.findByRole('button', { name: 'Generate Shot List' });
      expect(genBtn).not.toBeDisabled();
      fireEvent.click(genBtn);
      await waitFor(() => {
        expect(screen.getByText(/Shots \(1\)/i)).toBeInTheDocument();
      });

      // P0-4: Navigate to More -> Platform Plugins; first /pair|generate.*code/i control is the Generate 6-Digit Pairing Code CTA
      fireEvent.click(screen.getByRole('button', { name: 'More & Platform Plugins' }));
      await waitFor(() => {
        expect(screen.getByText(/5-Platform AI Plugin Hub/i)).toBeInTheDocument();
      });
      const pairTrigger = Array.from(
        document.querySelectorAll('button, a, [role="tab"], [role="button"]')
      ).find((el) => /pair|kimi.*pair|generate.*code/i.test(el.textContent || ''));
      expect(pairTrigger?.textContent).toMatch(/Generate 6-Digit Pairing Code/i);
      fireEvent.click(pairTrigger!);
      await waitFor(() => {
        expect(screen.getByText('482913')).toBeInTheDocument();
      });
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it('M6-T5 regression [F-B08]: prevents stale project-switch overwrites and formats ParseWarning objects cleanly in ScreenplayView', async () => {
    const projA = makeMockProject();
    projA.id = 'proj_race_a';
    projA.title = 'Project Alpha';
    projA.rawScreenplay = 'INT. ALPHA LAB - DAY\n\n/* unclosed boneyard\n';

    const projB = makeMockProject();
    projB.id = 'proj_race_b';
    projB.title = 'Project Beta';
    projB.rawScreenplay = 'INT. BETA DECK - NIGHT\n\nQuiet deck.\n';

    let resolveDelayedA!: () => void;
    const delayedAPromise = new Promise<void>((resolve) => {
      resolveDelayedA = resolve;
    });
    let getACalls = 0;

    globalThis.fetch = vi.fn().mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? 'GET').toUpperCase();
      if (url.endsWith('/api/health')) {
        return new Response(
          JSON.stringify({ status: 'ok', ffmpegAvailable: true, ffprobeAvailable: true, version: '1.0.0', providersReady: ['local-deterministic'] }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/api/projects') && method === 'GET') {
        return new Response(
          JSON.stringify({
            projects: [
              { id: projA.id, title: projA.title, targetModelProfile: 'seedance-2.5', formatSource: 'fountain', sceneCount: 1, shotCount: 0, assetCount: 0, revision: 1, createdAt: projA.createdAt, updatedAt: projA.updatedAt },
              { id: projB.id, title: projB.title, targetModelProfile: 'seedance-2.5', formatSource: 'fountain', sceneCount: 1, shotCount: 0, assetCount: 0, revision: 1, createdAt: projB.createdAt, updatedAt: projB.updatedAt },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith(`/api/projects/${projA.id}`) && method === 'GET') {
        getACalls += 1;
        if (getACalls >= 2) {
          await delayedAPromise;
        }
        return new Response(JSON.stringify({ project: projA }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${projB.id}`) && method === 'GET') {
        return new Response(JSON.stringify({ project: projB }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.endsWith(`/api/projects/${projA.id}/screenplay/parse`) && method === 'POST') {
        return new Response(
          JSON.stringify({
            projectId: projA.id,
            format: 'fountain',
            ast: { format: 'fountain', scenes: [], warnings: [], titlePage: { custom: {} } },
            scenes: [{ sceneId: 'sc_1', sceneNumber: '1', slugline: 'INT. ALPHA LAB - DAY', elements: [] }],
            breakdown: {},
            visualBible: projA.visualBible,
            warnings: [
              {
                code: 'UNCLOSED_BONEYARD',
                severity: 'warning',
                line: 3,
                message: 'Unclosed boneyard comment "/*" started at line 3 reached EOF.',
              },
            ],
            project: projA,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Active project' })).toHaveValue(projA.id);
    });

    // 1. Parse screenplay returning structured ParseWarning object -> renders human-readable text (never [object Object])
    fireEvent.click(screen.getByRole('button', { name: 'Parse Screenplay' }));
    await waitFor(() => {
      expect(screen.getByText(/UNCLOSED_BONEYARD/i)).toBeInTheDocument();
    });
    expect(screen.queryByText(/\[object Object\]/)).toBeNull();

    // 2. Rapid project switch: switch to B, then back to A (delayed), then immediately to B again
    const selector = screen.getByRole('combobox', { name: 'Active project' });
    fireEvent.change(selector, { target: { value: projA.id } }); // triggers delayed GET A (#2)
    fireEvent.change(selector, { target: { value: projB.id } }); // resolves immediately to B
    await waitFor(() => {
      expect(screen.getByRole('combobox', { name: 'Active project' })).toHaveValue(projB.id);
    });

    // Now resolve the stale delayed A request -> active project MUST remain B
    resolveDelayedA();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.getByRole('combobox', { name: 'Active project' })).toHaveValue(projB.id);
  });
});



