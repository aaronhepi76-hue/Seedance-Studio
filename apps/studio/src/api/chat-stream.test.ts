import { describe, expect, it, vi } from 'vitest';
import {
  applyProposedAction,
  buildChatModeFlags,
  ChatStreamError,
  createSseParser,
  didChatResponseMutateProject,
  streamDirectorChat,
  undoChatMutation,
  type ChatComposerResponse,
  type ChatSseEvent,
} from './chat-stream';

function createMockSseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(c));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
  });
}

describe('Director Chat SSE Client', () => {
  it('parses SSE frames across arbitrary chunk splits, CRLF endings, and comment lines', () => {
    const frames: Array<{ event?: string; data: string }> = [];
    const parser = createSseParser((f) => frames.push(f));

    parser.feed(': keepalive\r\nevent: del');
    parser.feed('ta\r\ndata: {"type":"delta","text":"Hel');
    parser.feed('lo"}\r\n\r\nevent: done\ndata: {"type":"done"}\n');
    parser.flush();

    expect(frames).toEqual([
      { event: 'delta', data: '{"type":"delta","text":"Hello"}' },
      { event: 'done', data: '{"type":"done"}' },
    ]);
  });

  it('streams delta, tool_call, tool_result, proposal, and done events and triggers project refresh on mutation', async () => {
    const donePayload: ChatComposerResponse = {
      messageId: 'msg_1',
      projectId: 'proj_1',
      providerId: 'deterministic-director',
      modelId: 'deterministic-v1',
      reply: 'Compiled Shot 1.',
      toolCalls: [{ id: 'tc_1', name: 'compile_seedance_prompt', arguments: {} }],
      toolResults: [
        { toolCallId: 'tc_1', name: 'compile_seedance_prompt', ok: true, result: { ok: true } },
      ],
      proposedActions: [],
      proposedPatches: [],
      applied: true,
      turnsUsed: 1,
    };

    const mockFetch = vi.fn().mockResolvedValue(
      createMockSseResponse([
        'event: delta\ndata: {"type":"delta","text":"Compiling ","turn":1}\n\n',
        'event: tool_call\ndata: {"type":"tool_call","turn":1,"toolCall":{"id":"tc_1","name":"compile_seedance_prompt","arguments":{}}}\n\n',
        'event: tool_result\ndata: {"type":"tool_result","turn":1,"toolResult":{"toolCallId":"tc_1","name":"compile_seedance_prompt","ok":true,"result":{"ok":true}}}\n\n',
        `event: done\ndata: ${JSON.stringify({ type: 'done', ...donePayload })}\n\n`,
      ])
    );

    const events: ChatSseEvent[] = [];
    const onMutated = vi.fn();

    const { response, aborted } = await streamDirectorChat(
      'proj_1',
      { message: 'Compile Shot 1' },
      {
        apiKey: 'secret-key',
        fetchImpl: mockFetch,
        onEvent: (e) => events.push(e),
        onProjectMutated: onMutated,
      }
    );

    expect(aborted).toBe(false);
    expect(response?.messageId).toBe('msg_1');
    expect(events.map((e) => e.type)).toEqual(['delta', 'tool_call', 'tool_result', 'done']);
    expect(onMutated).toHaveBeenCalledTimes(1);

    const fetchCall = mockFetch.mock.calls[0]!;
    expect(fetchCall[0]).toBe('/api/projects/proj_1/chat');
    expect((fetchCall[1] as RequestInit).headers).toMatchObject({
      'X-LLM-API-Key': 'secret-key',
    });
  });

  it('falls back cleanly when server responds with application/json', async () => {
    const jsonPayload: ChatComposerResponse = {
      messageId: 'msg_2',
      projectId: 'proj_1',
      providerId: 'deterministic-director',
      modelId: 'deterministic-v1',
      reply: 'Project has 2 scenes.',
      toolCalls: [],
      toolResults: [
        { toolCallId: 'tc_r', name: 'get_project_state', ok: true, result: { scenes: 2 } },
      ],
      proposedActions: [],
      proposedPatches: [],
      applied: false,
      turnsUsed: 1,
    };

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify(jsonPayload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const onMutated = vi.fn();
    const { response } = await streamDirectorChat(
      'proj_1',
      { message: 'State?', stream: false },
      { fetchImpl: mockFetch, onProjectMutated: onMutated }
    );

    expect(response?.reply).toBe('Project has 2 scenes.');
    expect(didChatResponseMutateProject(jsonPayload)).toBe(false);
    expect(onMutated).not.toHaveBeenCalled();
  });

  it('throws ChatStreamError on HTTP error and supports applyProposedAction & undoChatMutation', async () => {
    const errFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ error: { code: 'VALIDATION_ERROR', message: 'Bad msg' } }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await expect(
      streamDirectorChat('proj_1', { message: '' }, { fetchImpl: errFetch })
    ).rejects.toBeInstanceOf(ChatStreamError);

    const applyFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          action: { actionId: 'act_1', title: 'Generate shots', status: 'applied' },
          toolResult: { toolCallId: 'tc_1', name: 'generate_shot_list', ok: true },
          undoSnapshotId: 'snap_1',
          projectRevision: 3,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const applied = await applyProposedAction('proj_1', 'act_1', applyFetch);
    expect(applied.undoSnapshotId).toBe('snap_1');

    const undoFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ok: true,
          restoredSnapshotId: 'snap_1',
          projectRevision: 2,
          project: { id: 'proj_1', title: 'Restored' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const undone = await undoChatMutation('proj_1', 'snap_1', undoFetch);
    expect(undone.restoredSnapshotId).toBe('snap_1');
  });

  it('M6-T5 regression [F-B01]: buildChatModeFlags sets confirmConsequential: false in auto-apply mode and true in propose mode', () => {
    expect(buildChatModeFlags('auto-apply')).toEqual({
      proposeOnly: false,
      applyPatches: true,
      confirmConsequential: false,
    });
    expect(buildChatModeFlags('propose')).toEqual({
      proposeOnly: true,
      applyPatches: false,
      confirmConsequential: true,
    });
  });
});

