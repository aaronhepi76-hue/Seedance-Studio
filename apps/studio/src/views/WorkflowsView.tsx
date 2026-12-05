import React, { useEffect, useState } from 'react';
import type {
  ScreenplayProject,
  WorkflowDefinition,
  WorkflowExecutionTrace,
} from '@seedance/core';
import { StudioApiError, studioApi } from '../api/client';
import { WorkflowDagSvg } from '../components/WorkflowDagSvg';
import { SAMPLE_CUSTOM_WORKFLOW_YAML } from '../utils/samples';

export interface WorkflowsViewProps {
  project: ScreenplayProject;
  onProjectMutated: () => Promise<void> | void;
}

export const WorkflowsView: React.FC<WorkflowsViewProps> = ({
  project,
  onProjectMutated,
}) => {
  const [workflows, setWorkflows] = useState<WorkflowDefinition[]>([]);
  const [selectedId, setSelectedId] = useState<string>('');
  const [filter, setFilter] = useState<'all' | 'builtin' | 'custom'>('all');
  const [dryRun, setDryRun] = useState(false);
  const [inputsJson, setInputsJson] = useState('{}');
  const [trace, setTrace] = useState<WorkflowExecutionTrace | null>(null);
  const [manifestText, setManifestText] = useState('');
  const [busy, setBusy] = useState<'run' | 'register' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [validationDetails, setValidationDetails] = useState<unknown>(null);

  const loadWorkflows = async () => {
    try {
      const res = await studioApi.listWorkflows();
      setWorkflows(res.workflows);
      if (!selectedId && res.workflows[0]) {
        setSelectedId(res.workflows[0].metadata.id);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load workflows');
    }
  };

  useEffect(() => {
    void loadWorkflows();
  }, []);

  const filteredWorkflows = workflows.filter((wf) => {
    if (filter === 'builtin') return Boolean(wf.metadata.builtIn);
    if (filter === 'custom') return !wf.metadata.builtIn;
    return true;
  });

  const selectedWorkflow =
    workflows.find((w) => w.metadata.id === selectedId) ?? filteredWorkflows[0] ?? null;

  const handleRunWorkflow = async (gateDecision?: {
    stepId: string;
    approved: boolean;
  }) => {
    if (!selectedWorkflow) return;
    setBusy('run');
    setError(null);
    setNotice(null);
    setValidationDetails(null);
    try {
      let parsedInputs: Record<string, unknown> = {};
      if (inputsJson.trim()) {
        parsedInputs = JSON.parse(inputsJson) as Record<string, unknown>;
      }
      const res = await studioApi.runWorkflow(project.id, selectedWorkflow.metadata.id, {
        inputs: parsedInputs,
        dryRun,
        ...(gateDecision && trace
          ? {
              resumeExecutionId: trace.executionId,
              gateDecision,
            }
          : {}),
      });
      setTrace(res);
      setNotice(
        `Workflow "${selectedWorkflow.metadata.name}" finished with status: ${res.status} (${res.stepTraces.length} step(s)).`
      );
      await onProjectMutated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Workflow execution failed');
    } finally {
      setBusy(null);
    }
  };

  const handleRegisterCustomWorkflow = async () => {
    if (!manifestText.trim()) {
      setError('Paste a custom workflow YAML or JSON manifest first, or load the sample.');
      return;
    }
    setBusy('register');
    setError(null);
    setNotice(null);
    setValidationDetails(null);
    try {
      const res = await studioApi.registerWorkflowManifest(manifestText);
      await loadWorkflows();
      setSelectedId(res.workflowId);
      setNotice(
        `Registered custom workflow "${res.workflow.metadata.name}" (${res.workflowId}) — order: ${res.executionOrder.join(' → ')}.`
      );
    } catch (err) {
      if (err instanceof StudioApiError) {
        setError(`${err.code}: ${err.message}`);
        setValidationDetails(err.details ?? err.issues ?? null);
      } else {
        setError(err instanceof Error ? err.message : 'Failed to register custom workflow');
      }
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="stack-md" aria-label="Workflows workspace">
      <div className="section-header">
        <div>
          <h2>Seedance Workflows &amp; Custom Workflow Plugins</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Run built-in Seedance filmmaking workflows or plug in your own declarative YAML/JSON
            DAG workflows with cycle detection, cost guards, and live step traces.
          </div>
        </div>
        <div className="btn-group">
          {(['all', 'builtin', 'custom'] as const).map((f) => (
            <button
              key={f}
              type="button"
              className={`btn btn-sm ${filter === f ? 'btn-active' : ''}`}
              onClick={() => setFilter(f)}
            >
              {f === 'all' ? `All (${workflows.length})` : f === 'builtin' ? 'Built-In' : 'Custom'}
            </button>
          ))}
        </div>
      </div>

      {notice && <div className="alert alert-success">{notice}</div>}
      {error && (
        <div className="alert alert-error stack-sm" role="alert">
          <div>{error}</div>
          {validationDetails !== null && (
            <pre>{JSON.stringify(validationDetails, null, 2)}</pre>
          )}
        </div>
      )}

      <div className="split-grid">
        {/* Catalog */}
        <div className="card stack-sm">
          <h3>Workflow Catalog ({filteredWorkflows.length})</h3>
          <div className="stack-sm">
            {filteredWorkflows.map((wf) => {
              const active = wf.metadata.id === selectedWorkflow?.metadata.id;
              return (
                <button
                  key={wf.metadata.id}
                  type="button"
                  className={`card-subtle stack-sm ${active ? 'btn-active' : ''}`}
                  style={{
                    textAlign: 'left',
                    borderColor: active ? 'var(--accent-cyan)' : undefined,
                  }}
                  onClick={() => {
                    setSelectedId(wf.metadata.id);
                    setTrace(null);
                  }}
                >
                  <div className="toolbar" style={{ justifyContent: 'space-between', width: '100%' }}>
                    <strong>{wf.metadata.name}</strong>
                    <span className={`badge ${wf.metadata.builtIn ? 'badge-amber' : 'badge-cyan'}`}>
                      {wf.metadata.builtIn ? 'Built-in' : 'Custom'}
                    </span>
                  </div>
                  <div className="muted" style={{ fontSize: 12 }}>
                    {wf.metadata.description}
                  </div>
                  <div className="pill-row">
                    <span className="badge mono">{wf.metadata.id}</span>
                    <span className="badge">{wf.steps.length} steps</span>
                    {(wf.metadata.tags ?? []).slice(0, 3).map((t) => (
                      <span key={t} className="badge">
                        #{t}
                      </span>
                    ))}
                  </div>
                </button>
              );
            })}
          </div>
        </div>

        {/* Selected Workflow DAG & Execution */}
        <div className="card stack-sm">
          {selectedWorkflow ? (
            <>
              <div className="section-header" style={{ marginBottom: 2 }}>
                <div>
                  <h3>{selectedWorkflow.metadata.name}</h3>
                  <div className="muted mono" style={{ fontSize: 11 }}>
                    {selectedWorkflow.metadata.id} · v{selectedWorkflow.metadata.version}
                  </div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy !== null}
                  onClick={() => void handleRunWorkflow()}
                >
                  {busy === 'run' ? 'Running…' : 'Run Workflow'}
                </button>
              </div>

              <WorkflowDagSvg workflow={selectedWorkflow} trace={trace} />

              <div className="toolbar">
                <label className="toolbar" style={{ fontSize: 12 }}>
                  <input
                    type="checkbox"
                    checked={dryRun}
                    onChange={(e) => setDryRun(e.target.checked)}
                  />
                  <span>Dry Run (validate plan without side effects)</span>
                </label>
              </div>

              <label className="field">
                <span className="field-label">Workflow Inputs JSON</span>
                <textarea
                  aria-label="Workflow inputs JSON"
                  rows={2}
                  value={inputsJson}
                  onChange={(e) => setInputsJson(e.target.value)}
                />
              </label>

              {trace && (
                <div className="stack-sm">
                  <div className="toolbar" style={{ justifyContent: 'space-between' }}>
                    <strong>Execution Trace ({trace.executionId})</strong>
                    <span
                      className={`badge ${
                        trace.status === 'completed'
                          ? 'badge-emerald'
                          : trace.status === 'paused_for_approval'
                            ? 'badge-amber'
                            : 'badge-rose'
                      }`}
                    >
                      {trace.status}
                    </span>
                  </div>

                  {trace.status === 'paused_for_approval' && trace.pausedAtStepId && (
                    <div className="alert alert-warn toolbar" style={{ justifyContent: 'space-between' }}>
                      <span>Human approval gate paused at step: {trace.pausedAtStepId}</span>
                      <div className="btn-group">
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          onClick={() =>
                            void handleRunWorkflow({
                              stepId: trace.pausedAtStepId!,
                              approved: true,
                            })
                          }
                        >
                          Approve Gate
                        </button>
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() =>
                            void handleRunWorkflow({
                              stepId: trace.pausedAtStepId!,
                              approved: false,
                            })
                          }
                        >
                          Reject
                        </button>
                      </div>
                    </div>
                  )}

                  <div className="table-scroll">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Step</th>
                          <th>Type</th>
                          <th>Status</th>
                          <th>Duration</th>
                          <th>Output / Error</th>
                        </tr>
                      </thead>
                      <tbody>
                        {trace.stepTraces.map((st) => (
                          <tr key={st.stepId}>
                            <td className="mono">{st.stepId}</td>
                            <td>{st.type}</td>
                            <td>
                              <span
                                className={`badge ${
                                  st.status === 'completed'
                                    ? 'badge-emerald'
                                    : st.status === 'failed'
                                      ? 'badge-rose'
                                      : 'badge-amber'
                                }`}
                              >
                                {st.status}
                              </span>
                            </td>
                            <td className="mono">{st.durationMs ?? 0}ms</td>
                            <td className="mono" style={{ fontSize: 11 }}>
                              {st.error
                                ? st.error
                                : st.output
                                  ? JSON.stringify(st.output).slice(0, 140)
                                  : 'ok'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          ) : (
            <div className="muted">Select a workflow to inspect its DAG and run it.</div>
          )}
        </div>
      </div>

      {/* Plug In Custom Workflow Editor */}
      <div className="card stack-sm">
        <div className="section-header" style={{ marginBottom: 4 }}>
          <div>
            <h3>Plug In Custom Workflow (YAML / JSON)</h3>
            <div className="muted" style={{ fontSize: 12 }}>
              Define a `seedance-studio/v1` WorkflowPlugin DAG; cycles and schema errors are caught
              before registration.
            </div>
          </div>
          <div className="toolbar">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setManifestText(SAMPLE_CUSTOM_WORKFLOW_YAML)}
            >
              Load Sample Custom YAML
            </button>
            <button
              type="button"
              className="btn btn-cyan"
              disabled={busy !== null}
              onClick={() => void handleRegisterCustomWorkflow()}
            >
              {busy === 'register' ? 'Registering…' : 'Register Custom Workflow'}
            </button>
          </div>
        </div>

        <textarea
          aria-label="Custom workflow manifest"
          rows={10}
          placeholder="Paste .sdworkflow.yaml or JSON workflow manifest here..."
          value={manifestText}
          onChange={(e) => setManifestText(e.target.value)}
        />
      </div>
    </section>
  );
};
