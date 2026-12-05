import React, { useEffect, useState } from 'react';
import type { ScreenplayProject } from '@seedance/core';
import {
  studioApi,
  type MobilePairResponse,
  type PlatformPluginBundle,
  type PluginPlatformId,
} from '../api/client';
import { encodeDeepLinkImport } from '../utils/deep-link';

export interface PlatformPluginsViewProps {
  project: ScreenplayProject | null;
  incomingPairCode?: string;
}

const PLATFORMS: Array<{ id: PluginPlatformId; label: string; subtitle: string }> = [
  { id: 'antigravity', label: 'Antigravity', subtitle: 'Workspace Skill + MCP + Native Media' },
  { id: 'claude', label: 'Claude', subtitle: 'Claude Code / Desktop Plugin + MCP' },
  { id: 'chatgpt', label: 'ChatGPT', subtitle: 'Custom GPT OpenAPI 3.1 (≤30 ops) + Remote MCP' },
  { id: 'gemini', label: 'Gemini', subtitle: 'Gemini CLI Extension + Gem Pack' },
  { id: 'kimi-mobile', label: 'Kimi K Mobile', subtitle: 'Phone PWA + Share Target + Mobile Bridge' },
];

export function countBundleTools(tools: unknown): number {
  if (Array.isArray(tools)) {
    return tools.length;
  }
  if (tools && typeof tools === 'object') {
    const obj = tools as Record<string, unknown>;
    if (Array.isArray(obj['tools'])) {
      let count = 0;
      for (const bucket of obj['tools']) {
        if (bucket && typeof bucket === 'object') {
          const decls = (bucket as Record<string, unknown>)['functionDeclarations'];
          if (Array.isArray(decls)) {
            count += decls.length;
          }
        }
      }
      return count;
    }
    if (Array.isArray(obj['functionDeclarations'])) {
      return obj['functionDeclarations'].length;
    }
  }
  return 0;
}

export const PlatformPluginsView: React.FC<PlatformPluginsViewProps> = ({
  project,
  incomingPairCode,
}) => {
  const [selectedPlatform, setSelectedPlatform] = useState<PluginPlatformId>(
    incomingPairCode ? 'kimi-mobile' : 'antigravity'
  );
  const [bundle, setBundle] = useState<PlatformPluginBundle | null>(null);
  const [loading, setLoading] = useState(false);
  const [pairing, setPairing] = useState<MobilePairResponse | null>(null);
  const [pairBusy, setPairBusy] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [deepLinkTitle, setDeepLinkTitle] = useState(project?.title ?? 'Phone Pitch Script');
  const [deepLinkScript, setDeepLinkScript] = useState(
    'INT. SUBWAY PLATFORM - NIGHT\n\nLINA checks her watch as the express train roars in.\n\nLINA\nRight on schedule.'
  );
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    studioApi
      .getPlatformPlugin(selectedPlatform)
      .then((data) => {
        if (!cancelled) setBundle(data);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : 'Failed to load platform plugin bundle');
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPlatform]);

  const copyText = async (key: string, text: string) => {
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard API unavailable');
      }
      await navigator.clipboard.writeText(text);
      setError(null);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1600);
    } catch {
      setCopiedKey(null);
      setError('Unable to copy to clipboard — please select and copy the text manually.');
    }
  };

  const handleGeneratePairing = async () => {
    setPairBusy(true);
    setError(null);
    try {
      const res = await studioApi.createMobilePairing({
        projectId: project?.id,
        deviceLabel: 'Kimi K Mobile Phone',
        ttlSeconds: 900,
      });
      setPairing(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to generate pairing code');
    } finally {
      setPairBusy(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : 'http://127.0.0.1:4173';
  const generatedDeepLink = `${origin}/?import=${encodeDeepLinkImport({
    title: deepLinkTitle.trim() || 'Mobile Script',
    screenplay: deepLinkScript,
    format: 'fountain',
  })}`;

  return (
    <section className="stack-md" aria-label="Platform Plugins workspace">
      <div className="section-header">
        <div>
          <h2>5-Platform AI Plugin Hub</h2>
          <div className="muted" style={{ fontSize: 12 }}>
            Connect Seedance Director Studio to Antigravity, Claude, ChatGPT, Gemini, and Kimi K on
            phone with validated manifests, live MCP/OpenAPI endpoints, and mobile pairing.
          </div>
        </div>
      </div>

      {incomingPairCode && (
        <div className="alert alert-info">
          Incoming Kimi K Mobile pairing code detected: <strong className="mono">{incomingPairCode}</strong>
        </div>
      )}

      {error && (
        <div className="alert alert-error" role="alert">
          {error}
        </div>
      )}

      {/* 5 Platform Cards */}
      <div className="form-grid" role="tablist" aria-label="AI Platforms">
        {PLATFORMS.map((p) => {
          const active = p.id === selectedPlatform;
          return (
            <button
              key={p.id}
              type="button"
              role="tab"
              aria-selected={active}
              className={`card stack-sm ${active ? 'btn-active' : ''}`}
              style={{
                textAlign: 'left',
                borderColor: active ? 'var(--accent-cyan)' : undefined,
              }}
              onClick={() => setSelectedPlatform(p.id)}
            >
              <strong>{p.label}</strong>
              <span className="muted" style={{ fontSize: 12 }}>
                {p.subtitle}
              </span>
            </button>
          );
        })}
      </div>

      {/* Platform Bundle Details */}
      <div className="card stack-sm">
        {loading && <div className="muted">Loading {selectedPlatform} plugin bundle…</div>}
        {!loading && bundle && (
          <>
            <div className="section-header" style={{ marginBottom: 4 }}>
              <div>
                <h3>{bundle.name}</h3>
                <div className="muted" style={{ fontSize: 12 }}>
                  Platform: <span className="mono">{bundle.platform}</span> · v{bundle.version} ·{' '}
                  {countBundleTools(bundle.tools)} Canonical Tools
                </div>
              </div>
              <div className="pill-row">
                {bundle.operationCount !== undefined && (
                  <span className="badge badge-emerald">
                    OpenAPI Ops: {bundle.operationCount} / 30 max
                  </span>
                )}
                <button
                  type="button"
                  className="btn btn-sm btn-cyan"
                  onClick={() =>
                    void copyText('manifests', JSON.stringify(bundle.manifests, null, 2))
                  }
                >
                  {copiedKey === 'manifests' ? 'Copied Config!' : 'Copy Config JSON'}
                </button>
              </div>
            </div>

            {/* Live Endpoints */}
            <div className="card-subtle stack-sm">
              <strong>Live Studio Endpoints</strong>
              <div className="stack-sm" style={{ fontSize: 12 }}>
                {(
                  [
                    ['MCP Streamable HTTP', bundle.endpoints.mcpUrl],
                    ['OpenAPI 3.1 JSON', bundle.endpoints.openapiJsonUrl],
                    ['OpenAPI 3.1 YAML', bundle.endpoints.openapiYamlUrl],
                    ['PWA Manifest', bundle.endpoints.manifestUrl],
                  ] as const
                ).map(([label, url]) => (
                  <div
                    key={label}
                    className="toolbar"
                    style={{ justifyContent: 'space-between' }}
                  >
                    <span className="mono" style={{ overflowWrap: 'anywhere' }}>
                      <strong>{label}:</strong> {url}
                    </span>
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void copyText(label, url)}
                    >
                      {copiedKey === label ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                ))}
              </div>
            </div>

            {/* Install Steps & Disk Artifacts */}
            <div className="split-grid">
              <div className="card-subtle stack-sm">
                <strong>Install Steps</strong>
                <ol style={{ margin: 0, paddingLeft: 18 }} className="stack-sm">
                  {bundle.installSteps.map((step, idx) => (
                    <li key={idx} className="secondary" style={{ fontSize: 12 }}>
                      {step}
                    </li>
                  ))}
                </ol>
              </div>

              <div className="card-subtle stack-sm">
                <strong>Plugin Pack Files</strong>
                <div className="pill-row">
                  {bundle.files.map((f) => (
                    <span
                      key={f.path}
                      className={`badge ${f.presentOnDisk ? 'badge-emerald' : 'badge-amber'}`}
                    >
                      {f.presentOnDisk ? '✓' : '•'} {f.path}
                    </span>
                  ))}
                </div>
              </div>
            </div>

            {/* Config Snippet */}
            <div className="stack-sm">
              <strong>Platform Manifest / Config Snippet</strong>
              <pre>{JSON.stringify(bundle.manifests, null, 2)}</pre>
            </div>
          </>
        )}
      </div>

      {/* Kimi K Mobile Pairing & Deep-Link Generator */}
      <div className="card stack-sm" aria-label="Kimi K Mobile Bridge and Pairing">
        <div className="section-header" style={{ marginBottom: 4 }}>
          <div>
            <h3>Kimi K Mobile Pairing &amp; Deep-Link Bridge</h3>
            <div className="muted" style={{ fontSize: 12 }}>
              Pair Kimi K on your phone via a 6-digit code &amp; webhook, or generate a 1-tap{' '}
              <code>/?import=</code> screenplay deep link.
            </div>
          </div>
          <button
            type="button"
            className="btn btn-primary"
            disabled={pairBusy}
            onClick={() => void handleGeneratePairing()}
          >
            {pairBusy ? 'Generating…' : 'Generate 6-Digit Pairing Code'}
          </button>
        </div>

        {pairing && (
          <div className="card-subtle stack-sm" data-testid="kimi-pairing-result">
            <div className="toolbar" style={{ justifyContent: 'space-between' }}>
              <div>
                <div className="muted" style={{ fontSize: 11 }}>
                  6-Digit Mobile Pairing Code
                </div>
                <div
                  className="mono"
                  style={{ fontSize: 28, fontWeight: 800, color: 'var(--accent-amber)', letterSpacing: '0.18em' }}
                  data-testid="pairing-code-value"
                >
                  {pairing.code}
                </div>
              </div>
              <span className="badge badge-emerald">
                Expires {new Date(pairing.expiresAt).toLocaleTimeString()}
              </span>
            </div>

            <div className="mono" style={{ fontSize: 12, overflowWrap: 'anywhere' }}>
              <div>
                <strong>Webhook URL:</strong> {pairing.webhookUrl}
              </div>
              <div>
                <strong>Pairing Deep Link:</strong> {pairing.deepLinkUrl}
              </div>
            </div>

            <div className="toolbar">
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyText('pair-code', pairing.code)}
              >
                {copiedKey === 'pair-code' ? 'Copied Code' : 'Copy Code'}
              </button>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void copyText('pair-webhook', pairing.webhookUrl)}
              >
                {copiedKey === 'pair-webhook' ? 'Copied Webhook' : 'Copy Webhook URL'}
              </button>
            </div>
          </div>
        )}

        <div className="card-subtle stack-sm">
          <strong>Shareable /?import= Screenplay Deep-Link Generator</strong>
          <label className="field">
            <span className="field-label">Script Title</span>
            <input
              type="text"
              value={deepLinkTitle}
              onChange={(e) => setDeepLinkTitle(e.target.value)}
            />
          </label>
          <label className="field">
            <span className="field-label">Screenplay Snippet</span>
            <textarea
              rows={3}
              value={deepLinkScript}
              onChange={(e) => setDeepLinkScript(e.target.value)}
            />
          </label>
          <pre>{generatedDeepLink}</pre>
          <div className="toolbar">
            <button
              type="button"
              className="btn btn-sm btn-cyan"
              onClick={() => void copyText('deep-link', generatedDeepLink)}
            >
              {copiedKey === 'deep-link' ? 'Copied Deep Link!' : 'Copy Deep Link'}
            </button>
            <a href={generatedDeepLink} className="btn btn-sm">
              Test Deep Link
            </a>
          </div>
        </div>
      </div>
    </section>
  );
};
