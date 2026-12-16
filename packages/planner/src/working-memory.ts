import {
  INTERNAL_PROVENANCE_KEYS,
  sanitizeMetadataProvenance,
  stripInternalProvenanceFields,
  type SourceKind,
} from './provenance.js';

export interface ResolvedMember {
  id: string;
  name: string;
  username?: string;
}

export interface WorkingMemoryExternalMeta {
  provenance?: unknown;
  memoryProvenance?: unknown;
}

const UNSAFE_MEMORY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeKeySources(sources?: Iterable<SourceKind>): SourceKind[] {
  if (sources === undefined) {
    return ['unknown'];
  }
  const arr = [...sources];
  return sanitizeMetadataProvenance(arr) ?? ['unknown'];
}

function mergeKeySources(existing: readonly SourceKind[] | undefined, incoming: readonly SourceKind[]): SourceKind[] {
  return [...new Set([...(existing ?? []), ...incoming])];
}

export class WorkingMemory {
  private entities: Record<string, any> = {};
  private members: ResolvedMember[] = [];
  private provenanceByKey: Record<string, SourceKind[]> = {};

  setEntity(key: string, value: any, sources?: Iterable<SourceKind>): void {
    if (UNSAFE_MEMORY_KEYS.has(key) || INTERNAL_PROVENANCE_KEYS.has(key)) {
      return;
    }
    this.entities[key] = value;
    const normalized = normalizeKeySources(sources);
    if (key === '__observed') {
      this.provenanceByKey[key] = mergeKeySources(this.provenanceByKey[key], normalized);
    } else {
      this.provenanceByKey[key] = normalized;
    }
  }

  getEntity<T = any>(key: string): T | undefined {
    return this.entities[key];
  }

  deleteEntity(key: string): void {
    delete this.entities[key];
    delete this.provenanceByKey[key];
  }

  invalidateSite(siteId: string): void {
    for (const [key, val] of Object.entries(this.entities)) {
      if (key === '__observed' && val && typeof val === 'object') {
        const cleanedObserved: Record<string, unknown[]> = {};
        for (const [res, list] of Object.entries(val as Record<string, unknown[]>)) {
          if (Array.isArray(list)) {
            cleanedObserved[res] = list.filter((item) => {
              if (item && typeof item === 'object') {
                const sId = (item as Record<string, unknown>).siteId ?? (item as Record<string, unknown>).id;
                return sId !== siteId;
              }
              return true;
            });
          } else {
            cleanedObserved[res] = list;
          }
        }
        this.entities[key] = cleanedObserved;
      } else if (Array.isArray(val)) {
        this.entities[key] = val.filter((item) => {
          if (item && typeof item === 'object') {
            const sId = (item as Record<string, unknown>).siteId ?? (item as Record<string, unknown>).id;
            return sId !== siteId;
          }
          return true;
        });
      } else if (val && typeof val === 'object') {
        const sId = (val as Record<string, unknown>).siteId ?? (val as Record<string, unknown>).id;
        if (sId === siteId) {
          delete this.entities[key];
          delete this.provenanceByKey[key];
        }
      }
    }
  }

  addMember(member: ResolvedMember, sources?: Iterable<SourceKind>): void {
    const existingIndex = this.members.findIndex((m) => m.id === member.id);
    if (existingIndex >= 0) {
      this.members[existingIndex] = member;
    } else {
      this.members.push(member);
    }
    const normalized = normalizeKeySources(sources);
    this.provenanceByKey.members = mergeKeySources(this.provenanceByKey.members, normalized);
  }

  getMembers(): ResolvedMember[] {
    return [...this.members];
  }

  getProvenanceByKey(): Record<string, SourceKind[]> {
    const out: Record<string, SourceKind[]> = {};
    for (const key of Object.keys(this.entities)) {
      const entry = this.provenanceByKey[key];
      out[key] = entry && entry.length > 0 ? [...entry] : ['unknown'];
    }
    if (this.members.length > 0) {
      const entry = this.provenanceByKey.members;
      out.members = entry && entry.length > 0 ? [...entry] : ['unknown'];
    }
    return out;
  }

  getObservedSources(): Set<SourceKind> {
    const observed = new Set<SourceKind>();
    for (const key of Object.keys(this.entities)) {
      if (this.entities[key] === undefined) continue;
      const entry = sanitizeMetadataProvenance(this.provenanceByKey[key]);
      if (!entry) {
        observed.add('unknown');
      } else {
        for (const kind of entry) observed.add(kind);
      }
    }
    if (this.members.length > 0) {
      const entry = sanitizeMetadataProvenance(this.provenanceByKey.members);
      if (!entry) {
        observed.add('unknown');
      } else {
        for (const kind of entry) observed.add(kind);
      }
    }
    return observed;
  }

  getAll(): Record<string, any> {
    return this.toJSON();
  }

  toCleanJSON(): Record<string, any> {
    return {
      ...this.entities,
      ...(this.members.length > 0 ? { members: this.members } : {}),
    };
  }

  toJSON(): Record<string, any> {
    const base = this.toCleanJSON();
    const prov = this.getProvenanceByKey();
    if (Object.keys(prov).length === 0) {
      return base;
    }
    return {
      ...base,
      __provenance: prov,
    };
  }

  fromJSON(data: Record<string, any>, externalMeta?: WorkingMemoryExternalMeta): void {
    this.entities = {};
    this.members = [];
    this.provenanceByKey = {};
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return;
    }

    // When hydrating from persisted metadata, rely strictly on server-side externalMeta.memoryProvenance.
    const rawProvSource =
      externalMeta !== undefined ? externalMeta.memoryProvenance : data.__provenance;
    const provMap =
      rawProvSource && typeof rawProvSource === 'object' && !Array.isArray(rawProvSource)
        ? (rawProvSource as Record<string, unknown>)
        : null;

    if (Array.isArray(data.members) && data.members.length > 0) {
      this.members = [...data.members];
      const memberProv = provMap ? sanitizeMetadataProvenance(provMap.members) : null;
      this.provenanceByKey.members = memberProv ?? ['unknown'];
    }

    for (const [k, v] of Object.entries(data)) {
      if (k === 'members' || UNSAFE_MEMORY_KEYS.has(k) || INTERNAL_PROVENANCE_KEYS.has(k)) {
        continue;
      }
      if (v === undefined) continue;
      this.entities[k] = v;
      const keyProv =
        provMap && Object.hasOwn(provMap, k) ? sanitizeMetadataProvenance(provMap[k]) : null;
      this.provenanceByKey[k] = keyProv ?? ['unknown'];
    }
  }

  toPromptString(): string {
    const json = stripInternalProvenanceFields(this.toCleanJSON());
    if (Object.keys(json).length === 0) {
      return 'No entities resolved yet.';
    }
    return JSON.stringify(json, null, 2);
  }

  clear(): void {
    this.entities = {};
    this.members = [];
    this.provenanceByKey = {};
  }
}
