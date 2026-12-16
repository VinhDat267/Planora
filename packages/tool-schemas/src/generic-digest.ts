import type { GenericConnectionBinding } from './plugin.js';

export interface GenericDigestSourceEntry {
  pluginId: string;
  binding: GenericConnectionBinding;
  params: Record<string, unknown>;
}

export interface GenericDigestConfigV1 {
  version: 1;
  workspaceMode: 'personal' | 'organization';
  workspaceId: string | null;
  sources: GenericDigestSourceEntry[];
  destination: {
    pluginId: string;
    binding: GenericConnectionBinding;
    target: Record<string, unknown>;
  };
  includeAiSummary: boolean;
  focus?: string;
  configHash: string;
}

export interface DeliveryReceipt {
  externalId: string;
  permalink?: string;
}
