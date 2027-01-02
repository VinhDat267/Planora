import type { ChatMessage } from '../types';
import { normalizeRefusalResourceBlock } from './refusal-resource';

/** Use the same visible messages and timestamps for initial loads and conflict reloads. */
export function normalizeConversationMessages(messages: ChatMessage[]): ChatMessage[] {
  return messages.filter(message => message.metadata?.type !== 'working_memory' || message.content)
    .map(message => {
      const base: ChatMessage = {
        ...message,
        role: message.role || 'user',
        content: message.content || '',
        timestamp: message.created_at || message.timestamp,
      };
      if (base.metadata?.type === 'refusal' && base.metadata.blockedResource !== undefined) {
        const normalizedBlock = normalizeRefusalResourceBlock(base.metadata.blockedResource);
        const { blockedResource: _ignored, ...restMetadata } = base.metadata;
        return {
          ...base,
          metadata: {
            ...restMetadata,
            ...(normalizedBlock ? { blockedResource: normalizedBlock } : {}),
          },
        };
      }
      return base;
    });
}
