import React, { useEffect, useRef, useState } from 'react';
import type {
  ChatMessage,
  ChatProposedAction,
  ChatProviderId,
  ScreenplayProject,
  ToolCall,
  ToolResult,
} from '@seedance/core';
import {
  applyProposedAction,
  buildChatModeFlags,
  fetchChatHistory,
  streamDirectorChat,
  undoChatMutation,
  type ChatUndoSnapshotInfo,
} from '../api/chat-stream';

export interface DirectorChatComposerProps {
  project: ScreenplayProject | null;
  onProjectMutated: () => Promise<void> | void;
  onProjectReplaced: (project: ScreenplayProject) => void;
}

const PROVIDERS: Array<{ id: ChatProviderId; label: string }> = [
  { id: 'deterministic-director', label: 'Deterministic Director (Zero-Key)' },
  { id: 'gemini', label: 'Google Gemini' },
  { id: 'claude', label: 'Anthropic Claude' },
  { id: 'chatgpt', label: 'OpenAI ChatGPT' },
  { id: 'kimi', label: 'Moonshot Kimi K' },
  { id: 'antigravity-local', label: 'Antigravity / Local OpenAI' },
];

const QUICK_PROMPTS = [
  'Summarize project state and shot readiness',
  'Compile Shot 1 for Seedance 2.5 and check pre-flight lint',
  'Generate shot list with balanced pacing',
  'Auto-assemble timeline and prepare DAW export',
];

export const DirectorChatComposer: React.FC<DirectorChatComposerProps> = ({
  project,
  onProjectMutated,
  onProjectReplaced,
}) => {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [undoSnapshots, setUndoSnapshots] = useState<ChatUndoSnapshotInfo[]>([]);
  const [provider, setProvider] = useState<ChatProviderId>('deterministic-director');
  const [modelId, setModelId] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [mode, setMode] = useState<'propose' | 'auto-apply'>('auto-apply');
  const [draft, setDraft] = useState('');
  const [streaming, setStreaming] = useState(false);
  const [streamingText, setStreamingText] = useState('');
  const [liveToolCalls, setLiveToolCalls] = useState<ToolCall[]>([]);
  const [liveToolResults, setLiveToolResults] = useState<ToolResult[]>([]);
  const [liveProposals, setLiveProposals] = useState<ChatProposedAction[]>([]);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setStreamingText('');
    setLiveToolCalls([]);
    setLiveToolResults([]);
    setLiveProposals([]);
    setStatusMsg(null);
    setErrorMsg(null);

    if (!project?.id) {
      setMessages([]);
      setUndoSnapshots([]);
      return;
    }
    let cancelled = false;
    fetchChatHistory(project.id)
      .then((hist) => {
        if (!cancelled) {
          setMessages(hist.messages);
          setUndoSnapshots(hist.undoSnapshots);
        }
      })
      .catch(() => {
        if (!cancelled && project.chatHistory) {
          setMessages(project.chatHistory);
        }
      });
    return () => {
      cancelled = true;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, [project?.id]);

  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [messages, streamingText, liveToolCalls, liveProposals]);

  const sendMessage = async (textToSend?: string) => {
    const content = (textToSend ?? draft).trim();
    if (!project || !content || streaming) return;

    setDraft('');
    setErrorMsg(null);
    setStatusMsg(null);
    setStreaming(true);
    setStreamingText('');
    setLiveToolCalls([]);
    setLiveToolResults([]);
    setLiveProposals([]);

    const optimisticUser: ChatMessage = {
      id: `local_u_${Date.now()}`,
      projectId: project.id,
      role: 'user',
      content,
      createdAt: new Date().toISOString(),
    };
    setMessages((prev) => [...prev, optimisticUser]);

    const controller = new AbortController();
    abortRef.current = controller;
    const modeFlags = buildChatModeFlags(mode);

    try {
      const { response, aborted } = await streamDirectorChat(
        project.id,
        {
          message: content,
          provider,
          modelId: modelId.trim() || undefined,
          stream: true,
          ...modeFlags,
        },
        {
          apiKey: apiKey.trim() || undefined,
          signal: controller.signal,
          onEvent: (evt) => {
            if (controller.signal.aborted) return;
            if (evt.type === 'delta') {
              setStreamingText((prev) => prev + evt.text);
            } else if (evt.type === 'tool_call') {
              setLiveToolCalls((prev) => [...prev, evt.toolCall]);
            } else if (evt.type === 'tool_result') {
              setLiveToolResults((prev) => [...prev, evt.toolResult]);
            } else if (evt.type === 'proposal') {
              setLiveProposals((prev) => [...prev, evt.action]);
            }
          },
          onProjectMutated: () => {
            if (!controller.signal.aborted) {
              void onProjectMutated();
            }
          },
        }
      );

      if (!aborted && !controller.signal.aborted && response) {
        const assistantMsg: ChatMessage = {
          id: response.messageId,
          projectId: project.id,
          role: 'assistant',
          content: response.reply,
          providerId: response.providerId,
          modelId: response.modelId,
          createdAt: new Date().toISOString(),
          toolCalls: response.toolCalls,
          toolResults: response.toolResults,
          proposedActions: response.proposedActions,
          metadata: response.metadata,
        };
        setMessages((prev) => [...prev, assistantMsg]);
        if (response.undoSnapshotId) {
          setUndoSnapshots((prev) => [
            {
              snapshotId: response.undoSnapshotId!,
              chatMessageId: response.messageId,
              revision: project.revision + 1,
              createdAt: new Date().toISOString(),
            },
            ...prev,
          ]);
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setErrorMsg(err instanceof Error ? err.message : 'Director Chat request failed');
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
        setStreaming(false);
        setStreamingText('');
        setLiveToolCalls([]);
        setLiveToolResults([]);
        setLiveProposals([]);
      }
    }
  };

  const handleApplyAction = async (actionId: string) => {
    if (!project) return;
    setErrorMsg(null);
    try {
      const res = await applyProposedAction(project.id, actionId);
      setMessages((prev) =>
        prev.map((m) => ({
          ...m,
          proposedActions: m.proposedActions?.map((a) =>
            a.actionId === actionId ? { ...a, status: 'applied' } : a
          ),
        }))
      );
      setUndoSnapshots((prev) => [
        {
          snapshotId: res.undoSnapshotId,
          revision: res.projectRevision,
          createdAt: new Date().toISOString(),
        },
        ...prev,
      ]);
      setStatusMsg(`Applied "${res.action.title}" (rev ${res.projectRevision}).`);
      await onProjectMutated();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to apply proposed action');
    }
  };

  const handleUndo = async () => {
    if (!project) return;
    setErrorMsg(null);
    try {
      const latest = undoSnapshots[0]?.snapshotId;
      const res = await undoChatMutation(project.id, latest);
      onProjectReplaced(res.project);
      if (Array.isArray(res.project.chatHistory)) {
        setMessages(res.project.chatHistory);
      }
      setUndoSnapshots((prev) => prev.filter((s) => s.snapshotId !== res.restoredSnapshotId));
      setStatusMsg(`Restored snapshot ${res.restoredSnapshotId} (rev ${res.projectRevision}).`);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Nothing to undo yet');
    }
  };

  return (
    <div className="chat-panel" aria-label="Director Chat Composer">
      <div className="chat-header-controls">
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <select
            aria-label="LLM provider"
            value={provider}
            onChange={(e) => setProvider(e.target.value as ChatProviderId)}
            style={{ flex: '1 1 150px' }}
          >
            {PROVIDERS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowSettings((s) => !s)}
            aria-expanded={showSettings}
          >
            {showSettings ? 'Hide Keys' : 'Config'}
          </button>
        </div>

        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="btn-group" role="group" aria-label="Chat execution mode">
            <button
              type="button"
              className={`btn btn-sm ${mode === 'auto-apply' ? 'btn-active' : ''}`}
              aria-pressed={mode === 'auto-apply'}
              onClick={() => setMode('auto-apply')}
            >
              Auto-Apply
            </button>
            <button
              type="button"
              className={`btn btn-sm ${mode === 'propose' ? 'btn-active' : ''}`}
              aria-pressed={mode === 'propose'}
              onClick={() => setMode('propose')}
            >
              Propose
            </button>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={handleUndo}
            disabled={!project || undoSnapshots.length === 0}
          >
            Undo ({undoSnapshots.length})
          </button>
        </div>

        {showSettings && (
          <div className="stack-sm card-subtle">
            <label className="field">
              <span className="field-label">Model Override (optional)</span>
              <input
                type="text"
                placeholder="e.g. gemini-2.5-pro / claude-sonnet-4 / moonshot-v1-32k"
                value={modelId}
                onChange={(e) => setModelId(e.target.value)}
              />
            </label>
            <label className="field">
              <span className="field-label">API Key (sent via X-LLM-API-Key header only)</span>
              <input
                type="password"
                placeholder="Optional — empty falls back to Deterministic Director"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
              />
            </label>
          </div>
        )}
      </div>

      <div
        ref={scrollRef}
        className="chat-messages"
        role="log"
        aria-live="polite"
        aria-label="Director conversation log"
      >
        {messages.length === 0 && !streaming && (
          <div className="card-subtle stack-sm">
            <div style={{ fontWeight: 600 }}>Seedance Director Chat Composer</div>
            <div className="muted" style={{ fontSize: 12 }}>
              Ask the Director AI to break down scenes, compile Seedance 2.0/2.5 prompts, validate
              180° continuity, generate local/external media, edit timeline clips, or export to
              your DAW.
            </div>
            <div className="stack-sm">
              {QUICK_PROMPTS.map((q) => (
                <button
                  key={q}
                  type="button"
                  className="btn btn-sm"
                  style={{ justifyContent: 'flex-start', whiteSpace: 'normal', textAlign: 'left' }}
                  onClick={() => void sendMessage(q)}
                  disabled={!project}
                >
                  {q}
                </button>
              ))}
            </div>
          </div>
        )}

        {messages.map((msg) => (
          <div
            key={msg.id}
            data-role={msg.role}
            className={`chat-bubble stack-sm ${msg.role === 'user' ? 'chat-bubble-user' : ''}`}
          >
            <div className="toolbar" style={{ justifyContent: 'space-between', fontSize: 11 }}>
              <span className="badge">
                {msg.role === 'user' ? 'Director' : msg.providerId ?? 'Assistant'}
              </span>
              {msg.modelId && <span className="muted mono">{msg.modelId}</span>}
            </div>
            <div style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</div>

            {msg.toolCalls && msg.toolCalls.length > 0 && (
              <div className="stack-sm">
                {msg.toolCalls.map((tc) => {
                  const tr = msg.toolResults?.find((r) => r.toolCallId === tc.id);
                  return (
                    <details key={tc.id} className="card-subtle">
                      <summary style={{ cursor: 'pointer', fontSize: 12, fontWeight: 600 }}>
                        Tool: <span className="mono">{tc.name}</span>{' '}
                        {tr ? (tr.ok ? '✓' : '✗') : ''}
                      </summary>
                      <pre style={{ marginTop: 6 }}>
                        {JSON.stringify({ args: tc.arguments, result: tr?.result ?? tr?.error }, null, 2)}
                      </pre>
                    </details>
                  );
                })}
              </div>
            )}

            {msg.proposedActions && msg.proposedActions.length > 0 && (
              <div className="stack-sm">
                {msg.proposedActions.map((act) => (
                  <div key={act.actionId} className="card-subtle stack-sm">
                    <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                      <strong style={{ fontSize: 12 }}>{act.title}</strong>
                      <span
                        className={`badge ${
                          act.status === 'applied' ? 'badge-emerald' : 'badge-amber'
                        }`}
                      >
                        {act.status}
                      </span>
                    </div>
                    <div className="muted" style={{ fontSize: 12 }}>
                      {act.description}
                    </div>
                    {act.status === 'proposed' && (
                      <button
                        type="button"
                        className="btn btn-sm btn-primary"
                        onClick={() => void handleApplyAction(act.actionId)}
                      >
                        Apply Proposal
                      </button>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        ))}

        {streaming && (
          <div className="chat-bubble stack-sm">
            <span className="badge badge-cyan">Streaming…</span>
            {streamingText && <div style={{ whiteSpace: 'pre-wrap' }}>{streamingText}</div>}
            {liveToolCalls.map((tc) => (
              <div key={tc.id} className="badge badge-violet">
                Running tool: {tc.name}
              </div>
            ))}
            {liveToolResults.map((tr) => (
              <div key={tr.toolCallId} className="badge badge-emerald">
                Result: {tr.name} ({tr.ok ? 'ok' : 'error'})
              </div>
            ))}
            {liveProposals.map((act) => (
              <div key={act.actionId} className="badge badge-amber">
                Proposed: {act.title}
              </div>
            ))}
          </div>
        )}
      </div>

      {statusMsg && (
        <div className="alert alert-success" style={{ margin: '0 12px 6px' }}>
          {statusMsg}
        </div>
      )}
      {errorMsg && (
        <div className="alert alert-error" role="alert" style={{ margin: '0 12px 6px' }}>
          {errorMsg}
        </div>
      )}

      <form
        className="chat-input-bar"
        onSubmit={(e) => {
          e.preventDefault();
          void sendMessage();
        }}
      >
        <textarea
          aria-label="Director chat message"
          rows={2}
          placeholder={
            project
              ? 'Instruct the Director AI (e.g., "Compile Shot 1 for Seedance 2.5")…'
              : 'Create or select a project to start chatting…'
          }
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void sendMessage();
            }
          }}
          disabled={!project || streaming}
        />
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <span className="muted" style={{ fontSize: 11 }}>
            SSE Streaming · {mode === 'propose' ? 'Propose Diff' : 'Auto-Apply'}
          </span>
          <div className="btn-group">
            {streaming && (
              <button
                type="button"
                className="btn btn-sm btn-danger"
                onClick={() => abortRef.current?.abort()}
              >
                Stop
              </button>
            )}
            <button
              type="submit"
              className="btn btn-primary btn-sm"
              disabled={!project || streaming || !draft.trim()}
            >
              Send
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
