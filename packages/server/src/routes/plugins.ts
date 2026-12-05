import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import {
  exportAnthropicTools,
  exportAntigravityTools,
  exportGeminiTools,
  exportKimiTools,
  exportOpenAiTools,
  exportOpenApiToolMetadata,
} from '@seedance/core';
import type { FastifyInstance } from 'fastify';
import { notFound } from '../errors.js';
import { buildOpenApiDocument, countOpenApiOperations } from '../openapi/generator.js';
import { assertContainedInDir } from '../services/asset-storage.js';
import type { StudioService } from '../services/studio-service.js';
import { resolveRequestOrigin } from './health-openapi.js';

export const SUPPORTED_PLUGIN_PLATFORMS = [
  'antigravity',
  'claude',
  'chatgpt',
  'gemini',
  'kimi-mobile',
] as const;

export type PluginPlatform = (typeof SUPPORTED_PLUGIN_PLATFORMS)[number];

const PLATFORM_DISK_FILES: Record<PluginPlatform, readonly string[]> = {
  antigravity: [
    'plugins/antigravity/.antigravity-plugin/plugin.json',
    '.agents/skills/seedance-director/SKILL.md',
    '.agents/mcp_config.json',
  ],
  claude: [
    'plugins/claude/.claude-plugin/plugin.json',
    'plugins/claude/.mcp.json',
    'plugins/claude/claude_desktop_config.json',
    'plugins/claude/anthropic-tools.json',
  ],
  chatgpt: [
    'plugins/chatgpt/openapi.json',
    'plugins/chatgpt/openapi.yaml',
    'plugins/chatgpt/gpt-instructions.md',
    'plugins/chatgpt/mcp.json',
    'plugins/chatgpt/openai-tools.json',
  ],
  gemini: [
    'plugins/gemini/gemini-extension.json',
    'plugins/gemini/GEMINI.md',
    'plugins/gemini/gemini-tools.json',
    'plugins/gemini/commands/shotlist.toml',
    'plugins/gemini/gem-instructions.md',
  ],
  'kimi-mobile': [
    'plugins/kimi-mobile/kimi-tools.json',
    'plugins/kimi-mobile/kimi-mcp.json',
    'plugins/kimi-mobile/kimi-plus-prompt.md',
  ],
};

function stripClientSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(stripClientSecrets);
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === 'clientSecret' || k === 'client_secret') continue;
      out[k] = stripClientSecrets(v);
    }
    return out;
  }
  return value;
}

function inspectDiskFiles(workspaceRoot: string, relativePaths: readonly string[]) {
  const results: Array<{
    path: string;
    presentOnDisk: boolean;
    parsed?: unknown;
  }> = [];

  for (const rel of relativePaths) {
    const abs = assertContainedInDir(workspaceRoot, path.join(workspaceRoot, rel));
    if (!existsSync(abs)) {
      results.push({ path: rel, presentOnDisk: false });
      continue;
    }
    try {
      const content = readFileSync(abs, 'utf8');
      if (rel.endsWith('.json')) {
        results.push({
          path: rel,
          presentOnDisk: true,
          parsed: stripClientSecrets(JSON.parse(content)),
        });
      } else {
        results.push({
          path: rel,
          presentOnDisk: true,
        });
      }
    } catch {
      results.push({ path: rel, presentOnDisk: false });
    }
  }

  return results;
}

export function buildPlatformPluginBundle(
  platform: PluginPlatform,
  origin: string,
  workspaceRoot: string
): Record<string, unknown> {
  const endpoints = {
    baseUrl: origin,
    mcpUrl: `${origin}/mcp`,
    openapiJsonUrl: `${origin}/api/openapi.json`,
    openapiYamlUrl: `${origin}/api/openapi.yaml`,
    manifestUrl: `${origin}/manifest.webmanifest`,
  };

  const diskFiles = inspectDiskFiles(workspaceRoot, PLATFORM_DISK_FILES[platform]);

  switch (platform) {
    case 'antigravity':
      return {
        platform,
        name: 'Seedance Director Studio (Antigravity Plugin)',
        version: '0.1.0',
        endpoints,
        tools: exportAntigravityTools(),
        files: diskFiles,
        manifests: {
          pluginJson: {
            name: 'seedance-director-studio',
            version: '0.1.0',
            description: 'Screenplay-to-shot-by-shot Seedance 2.0/2.5 production studio with native Antigravity media bridge.',
            mcpConfigPath: '.agents/mcp_config.json',
            skillPath: '.agents/skills/seedance-director/SKILL.md',
          },
          mcpConfig: {
            mcpServers: {
              'seedance-director-studio': {
                command: 'node',
                args: ['packages/mcp/dist/cli.js'],
                env: {
                  STUDIO_API_URL: origin,
                },
              },
            },
          },
          nativeMediaBridge: {
            providerId: 'antigravity-native',
            ingestUrl: `${origin}/api/assets/ingest`,
            modes: ['antigravity-mcp-proxy', 'handoff', 'cli-hook'],
          },
        },
        installSteps: [
          'Start Seedance Director Studio server (`pnpm --filter @seedance/server start`).',
          'Add `.agents/mcp_config.json` or `~/.gemini/config/mcp_config.json` with `STUDIO_API_URL`.',
          'Use Antigravity native `generate_image` / MCP media tools and complete handoffs via `POST /api/assets/ingest`.',
        ],
      };

    case 'claude':
      return {
        platform,
        name: 'Seedance Director Studio (Claude Desktop & Claude Code Plugin)',
        version: '0.1.0',
        endpoints,
        tools: exportAnthropicTools(),
        files: diskFiles,
        manifests: {
          pluginJson: {
            name: 'seedance-director-studio',
            version: '0.1.0',
            description: 'Seedance 2.0 & 2.5 Director Studio MCP plugin for Claude.',
          },
          claudeDesktopConfig: {
            mcpServers: {
              'seedance-director-studio': {
                command: 'node',
                args: ['packages/mcp/dist/cli.js'],
                env: {
                  STUDIO_API_URL: origin,
                },
              },
            },
          },
          remoteMcp: {
            url: `${origin}/mcp`,
            transport: 'streamable-http',
          },
        },
        installSteps: [
          'Copy the `claudeDesktopConfig` entry into your Claude Desktop `claude_desktop_config.json`, or connect Claude Code to `.mcp.json`.',
          `Alternatively connect Remote MCP directly to \`${origin}/mcp\`.`,
        ],
      };

    case 'chatgpt': {
      const openApiDoc = buildOpenApiDocument({ serverUrl: origin });
      const opCount = countOpenApiOperations(openApiDoc);
      return {
        platform,
        name: 'Seedance Director Studio (ChatGPT Custom GPT Actions & Remote MCP)',
        version: '0.1.0',
        endpoints,
        tools: exportOpenAiTools(),
        openApiMetadata: exportOpenApiToolMetadata(),
        operationCount: opCount,
        files: diskFiles,
        manifests: {
          openapiJsonUrl: endpoints.openapiJsonUrl,
          openapiYamlUrl: endpoints.openapiYamlUrl,
          operationCount: opCount,
          remoteMcp: {
            name: 'seedance-director-studio',
            url: `${origin}/mcp`,
            transport: 'streamable-http',
            auth: { type: 'none' },
          },
        },
        installSteps: [
          `Import ${endpoints.openapiJsonUrl} (or ${endpoints.openapiYamlUrl}) into ChatGPT Custom GPT Actions (${opCount} operations, strictly <= 30).`,
          `Or configure ChatGPT Remote MCP pointing to ${endpoints.mcpUrl} using unauthenticated Streamable HTTP transport.`,
        ],
      };
    }

    case 'gemini':
      return {
        platform,
        name: 'Seedance Director Studio (Gemini CLI Extension & Gem Pack)',
        version: '0.1.0',
        endpoints,
        tools: exportGeminiTools(),
        files: diskFiles,
        manifests: {
          geminiExtension: {
            name: 'seedance-director-studio',
            version: '0.1.0',
            contextFileName: 'GEMINI.md',
            mcpServers: {
              'seedance-director-studio': {
                command: 'node',
                args: ['${extensionPath}/../../packages/mcp/dist/cli.js'],
                env: {
                  STUDIO_API_URL: '${STUDIO_API_URL}',
                },
              },
            },
            settings: [
              { name: 'Studio API URL', envVar: 'STUDIO_API_URL', default: origin },
              { name: 'Seedance Ark API Key', envVar: 'ARK_API_KEY', sensitive: true },
              { name: 'Gemini API Key', envVar: 'GEMINI_API_KEY', sensitive: true },
            ],
          },
        },
        installSteps: [
          'Install via Gemini CLI extension path pointing to `plugins/gemini/gemini-extension.json`.',
          'Set `STUDIO_API_URL`, and optionally `ARK_API_KEY` or `GEMINI_API_KEY`.',
        ],
      };

    case 'kimi-mobile':
      return {
        platform,
        name: 'Seedance Director Studio (Kimi K Mobile Bridge & PWA)',
        version: '0.1.0',
        endpoints,
        tools: exportKimiTools(),
        files: diskFiles,
        manifests: {
          apiEndpoints: ['https://api.moonshot.ai/v1', 'https://api.moonshot.cn/v1'],
          models: ['kimi-k2', 'kimi-k2.5', 'kimi-k3'],
          mobileBridge: {
            manifestUrl: `${origin}/manifest.webmanifest`,
            shareIntakeUrl: `${origin}/share-intake`,
            pairUrl: `${origin}/api/mobile/bridge/pair`,
            webhookUrl: `${origin}/api/mobile/bridge/webhook`,
            deepLinkTemplate: `${origin}/?import=<base64url>`,
          },
          mcp: {
            url: `${origin}/mcp`,
            transport: 'streamable-http',
          },
        },
        installSteps: [
          'Install the Seedance Director Studio PWA on Android or iOS from the browser menu.',
          'Generate a 6-digit pairing code via `POST /api/mobile/bridge/pair` to connect Kimi K Mobile or share scripts directly via Web Share Target (`/share-intake`) or `/?import=<base64url>`.',
        ],
      };
  }
}

export function registerPluginRoutes(app: FastifyInstance, service: StudioService): void {
  app.get<{ Params: { platform: string } }>('/api/plugins/:platform', async (request) => {
    const rawPlatform = request.params.platform;
    if (!(SUPPORTED_PLUGIN_PLATFORMS as readonly string[]).includes(rawPlatform)) {
      throw notFound(
        `Unknown plugin platform "${rawPlatform}"`,
        'UNKNOWN_PLATFORM',
        { supportedPlatforms: SUPPORTED_PLUGIN_PLATFORMS }
      );
    }
    const origin = resolveRequestOrigin(request, service.config.publicBaseUrl);
    return buildPlatformPluginBundle(
      rawPlatform as PluginPlatform,
      origin,
      service.config.workspaceRoot
    );
  });
}
