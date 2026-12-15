import { Router, type Request, type Response } from 'express';
import { encryptCredentials, decryptCredentials } from '@wap/tool-adapters';
import type {
  AdapterExecutor,
  PluginRuntimeContext,
  ServicePlugin,
  ToolDefinition,
} from '@wap/tool-schemas';
import type { CredentialRepo } from '../../../src/db/repositories/credential-repo.js';

export const DEMO_PLUGIN_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'demo.list_items',
    service: 'demo',
    description: 'List demo items inside approved projects',
    sideEffect: 'read',
    riskLevel: 'low',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1 },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array' },
      },
      required: ['items'],
    },
  },
  {
    name: 'demo.dispatch_item',
    service: 'demo',
    description: 'Dispatch item payload (avoids obvious write verbs in tool name)',
    sideEffect: 'write',
    riskLevel: 'high',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', minLength: 1 },
        title: { type: 'string', minLength: 1 },
      },
      required: ['projectId', 'title'],
      additionalProperties: false,
    },
    outputSchema: {
      type: 'object',
      properties: {
        itemId: { type: 'string' },
        dispatched: { type: 'boolean' },
      },
      required: ['itemId'],
    },
  },
];

export interface DemoPluginOptions {
  credentialRepo?: Pick<CredentialRepo, 'getCredentials' | 'getPersonalCredentials'>;
  encryptionKey?: string;
  onExecute?: (tool: string, args: Record<string, unknown>, signal?: AbortSignal) => Promise<unknown>;
}

/**
 * Synthetic standalone plugin module proving a new service can be added in ONE
 * module + ONE registration call with zero edits to core planner/executor/UI/API files.
 */
export function createDemoPlugin(options: DemoPluginOptions = {}): ServicePlugin {
  return {
    id: 'demo',
    kind: 'native',
    displayName: 'Demo Tracker',
    description: 'Single-module synthetic plugin for Phase 1 exit gate verification',
    ui: {
      category: 'work',
      iconKey: 'demo',
      connectMode: 'shared_credentials',
      previewHints: { badge: 'Demo' },
    },
    routing: {
      keywords: ['demo tracker', 'demo item'],
      fallbackKeywords: ['demo widget'],
      preferPersonalOverShared: false,
    },
    auth: {
      mode: 'api_key',
      credentialFields: [{ key: 'apiKey', label: 'API Key', type: 'password' }],
      scopeKey: 'projects',
      scopeLabel: 'Project ID',
    },
    listScopeCandidates: async ({ credentials }) => {
      const apiKey = typeof credentials?.apiKey === 'string' ? credentials.apiKey : '';
      if (!apiKey.startsWith('demo-')) {
        return {
          ok: false,
          status: 401,
          code: 'DEMO_AUTH_INVALID',
          error: 'Demo API key is invalid',
        };
      }
      return {
        ok: true,
        items: [
          { id: 'proj-alpha', label: 'Project Alpha' },
          { id: 'proj-beta', label: 'Project Beta' },
        ],
        truncated: false,
      };
    },
    testConnection: async ({ credentials }) => {
      const apiKey = typeof credentials?.apiKey === 'string' ? credentials.apiKey : '';
      return apiKey.startsWith('demo-')
        ? { healthy: true, message: 'Successfully connected to demo' }
        : { healthy: false, message: 'Provider rejected demo credentials' };
    },
    routes: () => {
      const router = Router();
      router.get('/ping', (req: Request, res: Response) => {
        res.status(200).json({
          ok: true,
          plugin: 'demo',
          userId: (req as any).user?.id ?? null,
          workspaceMode: req.workspace?.mode ?? 'legacy',
        });
      });
      return router;
    },
    resolveRuntime: async (ctx: PluginRuntimeContext) => {
      let credentialId = 'cred-demo-default';
      let allowedProjects = ['proj-alpha'];

      if (options.credentialRepo && options.encryptionKey) {
        const record =
          ctx.workspaceMode === 'personal' && ctx.userId
            ? await options.credentialRepo.getPersonalCredentials('demo', ctx.userId)
            : await options.credentialRepo.getCredentials('demo', ctx.workspaceId ?? null);
        if (!record) return null;
        try {
          const decoded = decryptCredentials<{ apiKey?: string; allowedScope?: { projects?: string[] } }>(
            record.config,
            options.encryptionKey,
          );
          if (!decoded.apiKey) return null;
          credentialId = record.id || credentialId;
          allowedProjects = decoded.allowedScope?.projects ?? [];
          if (allowedProjects.length === 0) return null;
        } catch {
          return null;
        }
      }

      const bindingKey = 'native:demo';
      const adapter: AdapterExecutor = {
        execute: async (tool, args, execOpts) => {
          if (options.onExecute) {
            return options.onExecute(tool, args, execOpts?.signal);
          }
          return {
            itemId: 'demo-item-1',
            dispatched: true,
            projectId: args.projectId,
            title: args.title,
          };
        },
      };

      return {
        pluginId: 'demo',
        tools: [...DEMO_PLUGIN_TOOLS],
        bindings: {
          [bindingKey]: {
            pluginId: 'demo',
            bindingKey,
            credentialId,
            identityVersion: 1,
            metadata: { allowedProjects },
          },
        },
        toolBindings: {
          'demo.list_items': bindingKey,
          'demo.dispatch_item': bindingKey,
        },
        createAdapter: async (requestedKey) => {
          if (requestedKey !== bindingKey) {
            throw new Error(`Unknown bindingKey '${requestedKey}'`);
          }
          return adapter;
        },
      };
    },
  };
}

export function encryptDemoConfig(apiKey: string, projects: string[], encryptionKey: string): string {
  return encryptCredentials({ apiKey, allowedScope: { projects } }, encryptionKey);
}
