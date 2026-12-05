import React from 'react';
import type { WorkflowDefinition, WorkflowExecutionTrace } from '@seedance/core';

export interface WorkflowDagSvgProps {
  workflow: WorkflowDefinition;
  trace?: WorkflowExecutionTrace | null;
}

interface PositionedNode {
  id: string;
  label: string;
  type: string;
  col: number;
  row: number;
  x: number;
  y: number;
  dependsOn: string[];
}

export const WorkflowDagSvg: React.FC<WorkflowDagSvgProps> = ({ workflow, trace }) => {
  const steps = workflow.steps ?? [];
  if (steps.length === 0) {
    return <div className="muted">No steps defined in this workflow.</div>;
  }

  // Compute topological column depth
  const depthMap = new Map<string, number>();
  const stepById = new Map(steps.map((s) => [s.id, s]));

  const computeDepth = (id: string, visiting = new Set<string>()): number => {
    const cached = depthMap.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const step = stepById.get(id);
    const deps = step?.dependsOn ?? [];
    const maxDep = deps.reduce(
      (acc, depId) => Math.max(acc, computeDepth(depId, new Set(visiting)) + 1),
      0
    );
    depthMap.set(id, maxDep);
    return maxDep;
  };

  const columns = new Map<number, typeof steps>();
  for (const step of steps) {
    const col = computeDepth(step.id);
    const bucket = columns.get(col) ?? [];
    bucket.push(step);
    columns.set(col, bucket);
  }

  const nodeW = 152;
  const nodeH = 54;
  const colGap = 42;
  const rowGap = 20;
  const padX = 18;
  const padY = 18;

  const numCols = Math.max(1, ...Array.from(columns.keys()).map((c) => c + 1));
  const maxRows = Math.max(1, ...Array.from(columns.values()).map((b) => b.length));

  const nodes: PositionedNode[] = [];
  for (const [col, bucket] of columns.entries()) {
    bucket.forEach((step, row) => {
      nodes.push({
        id: step.id,
        label: step.name || step.id,
        type: step.type,
        col,
        row,
        x: padX + col * (nodeW + colGap),
        y: padY + row * (nodeH + rowGap),
        dependsOn: step.dependsOn ?? [],
      });
    });
  }

  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const statusByStepId = new Map(
    (trace?.stepTraces ?? []).map((st) => [st.stepId, st.status])
  );

  const width = padX * 2 + numCols * nodeW + Math.max(0, numCols - 1) * colGap;
  const height = padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap;

  const statusColor = (status?: string) => {
    switch (status) {
      case 'completed':
        return '#34d399';
      case 'running':
        return '#22d3ee';
      case 'awaiting_approval':
        return '#f59e0b';
      case 'failed':
        return '#fb7185';
      case 'skipped':
        return '#8b98b5';
      default:
        return '#3d4b69';
    }
  };

  return (
    <div
      style={{
        width: '100%',
        maxWidth: '100%',
        overflowX: 'auto',
        border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-sm)',
        background: '#0a0d14',
        padding: 6,
      }}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        role="img"
        aria-label={`Workflow DAG for ${workflow.metadata.name}`}
        className="responsive-svg"
        style={{ width: '100%', maxWidth: '100%', height: 'auto', display: 'block' }}
      >
        {/* Edges */}
        {nodes.map((node) =>
          node.dependsOn.map((depId) => {
            const from = nodeById.get(depId);
            if (!from) return null;
            const x1 = from.x + nodeW;
            const y1 = from.y + nodeH / 2;
            const x2 = node.x;
            const y2 = node.y + nodeH / 2;
            const midX = (x1 + x2) / 2;
            return (
              <path
                key={`${depId}->${node.id}`}
                d={`M ${x1} ${y1} C ${midX} ${y1}, ${midX} ${y2}, ${x2} ${y2}`}
                fill="none"
                stroke="#3d4b69"
                strokeWidth={2}
              />
            );
          })
        )}

        {/* Nodes */}
        {nodes.map((node) => {
          const st = statusByStepId.get(node.id);
          const stroke = statusColor(st);
          const shortLabel =
            node.label.length > 21 ? `${node.label.slice(0, 19)}…` : node.label;
          return (
            <g key={node.id}>
              <rect
                x={node.x}
                y={node.y}
                width={nodeW}
                height={nodeH}
                rx={8}
                fill="#131722"
                stroke={stroke}
                strokeWidth={2}
              />
              <text
                x={node.x + 10}
                y={node.y + 22}
                fontSize="11"
                fontWeight="700"
                fill="#f1f5f9"
              >
                {shortLabel}
              </text>
              <text
                x={node.x + 10}
                y={node.y + 40}
                fontSize="9.5"
                fill="#8b98b5"
              >
                {node.type}
                {st ? ` · ${st}` : ''}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};
