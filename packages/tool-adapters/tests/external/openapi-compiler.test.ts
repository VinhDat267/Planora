import crypto from 'node:crypto';
import http from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { validateSchemaValue, type JSONSchema } from '@wap/tool-schemas';
import { StepError } from '../../src/base-adapter.js';
import { type AddressPolicyConfig } from '../../src/http/address-policy.js';
import {
  MAX_OPENAPI_ALIAS_COUNT,
  MAX_OPENAPI_DEPTH,
  MAX_OPENAPI_LOCAL_REF_EXPANSIONS,
  MAX_OPENAPI_OPERATIONS,
  MAX_OPENAPI_SPEC_BYTES,
  compileOpenApi,
  type OpenApiTransportSpec,
} from '../../src/external/openapi-compiler.js';
import type { OpenApiSkippedOperation } from '../../src/index.js';

const HTTPS_BASE_URL = new URL('https://api.example.com/v1');
const SANDBOX_LOOPBACK_POLICY: AddressPolicyConfig = {
  mode: 'sandbox',
  allowedPorts: new Set<number>(),
  allowSandboxLoopback: true,
};

function makeNestedObject(levels: number, leaf: unknown = { type: 'string' }): Record<string, unknown> {
  let curr: unknown = leaf;
  for (let i = 0; i < levels; i++) {
    curr = { nested: curr };
  }
  return curr as Record<string, unknown>;
}

describe('Task 3C: compileOpenApi (P2-02 YAML Core/AST Guard & M-03 Schema Compilation)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('compiles OpenAPI 3.0.3 YAML and 3.1.0 JSON specs with pinned baseUrl, sideEffect defaults, supports202, and response schemas', () => {
    const yamlSpec = `
openapi: 3.0.3
info:
  title: CRM API
  version: "1.0.0"
servers:
  - url: https://attacker.example.net/override
paths:
  /contacts/{contactId}:
    parameters:
      - name: X-Tenant-Id
        in: header
        required: true
        schema:
          type: string
    get:
      operationId: getContactById
      summary: Fetch contact
      description: Retrieve a contact record by id
      parameters:
        - name: contactId
          in: path
          required: true
          schema:
            type: string
        - name: includeNotes
          in: query
          required: false
          schema:
            type: boolean
      responses:
        200:
          description: Contact found
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/Contact"
  /contacts:
    post:
      operationId: createContact
      summary: Create contact
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              properties:
                email:
                  type: string
                nickname:
                  type: string
                  nullable: true
              required:
                - email
      responses:
        201:
          description: Created
          content:
            application/json:
              schema:
                type: object
                properties:
                  id:
                    type: string
                required:
                  - id
    delete:
      operationId: purgeContacts
      responses:
        204:
          description: Deleted
  /exports:
    post:
      operationId: startExport
      responses:
        202:
          description: Accepted async export
components:
  schemas:
    Contact:
      type: object
      properties:
        id:
          type: string
        name:
          type: string
          nullable: true
      required:
        - id
`;

    const compiled = compileOpenApi(yamlSpec, {
      slug: 'acme-crm',
      baseUrl: HTTPS_BASE_URL,
    });

    expect(compiled.truncated).toBe(false);
    expect(compiled.specSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(compiled.sanitizedSpecJson.openapi).toBe('3.0.3');
    expect(compiled.tools).toHaveLength(4);

    const getTool = compiled.tools.find((t) => t.toolKey === 'get_contact_by_id')!;
    expect(getTool).toBeDefined();
    expect(getTool.definition.name).toBe('ext.acme-crm.get_contact_by_id');
    expect(getTool.definition.service).toBe('ext.acme-crm');
    expect(getTool.definition.sideEffect).toBe('read');
    expect(getTool.definition.riskLevel).toBe('low');

    const getTransport = getTool.transportSpec as unknown as OpenApiTransportSpec;
    expect(getTransport.driverType).toBe('openapi_rest');
    expect(getTransport.method).toBe('GET');
    expect(getTransport.pathTemplate).toBe('/contacts/{contactId}');
    // Must ignore spec.servers and pin options.baseUrl
    expect(getTransport.baseUrl).toBe('https://api.example.com/v1');
    expect(getTransport.supports202).toBe(false);
    expect(getTransport.hasResponseDataSchema).toBe(true);

    const outProps = getTool.definition.outputSchema.properties as Record<string, JSONSchema>;
    expect(outProps.statusCode).toEqual({ type: 'integer' });
    expect(outProps.deliveryState).toEqual({
      type: 'string',
      enum: ['completed', 'accepted_async'],
    });
    expect(outProps.data?.properties?.id).toEqual({ type: 'string' });
    // OpenAPI 3.0 nullable: true normalized so validateSchemaValue accepts null
    expect(
      validateSchemaValue(
        {
          statusCode: 200,
          deliveryState: 'completed',
          data: { id: 'c1', name: null },
        },
        getTool.definition.outputSchema,
        'output',
        'resolved',
      ),
    ).toBeNull();

    expect(
      validateSchemaValue(
        { contactId: 'c1', includeNotes: true, 'X-Tenant-Id': 't1' },
        getTool.definition.inputSchema,
        'args',
        'resolved',
      ),
    ).toBeNull();

    const createTool = compiled.tools.find((t) => t.toolKey === 'create_contact')!;
    expect(createTool.definition.sideEffect).toBe('write');
    expect(createTool.definition.riskLevel).toBe('medium');
    expect((createTool.transportSpec as unknown as OpenApiTransportSpec).hasResponseDataSchema).toBe(true);
    expect(
      validateSchemaValue(
        { email: 'a@example.com', nickname: null },
        createTool.definition.inputSchema,
        'args',
        'resolved',
      ),
    ).toBeNull();

    const deleteTool = compiled.tools.find((t) => t.toolKey === 'purge_contacts')!;
    expect(deleteTool.definition.sideEffect).toBe('write');
    expect(deleteTool.definition.riskLevel).toBe('high');
    expect((deleteTool.transportSpec as unknown as OpenApiTransportSpec).hasResponseDataSchema).toBe(false);
    expect(deleteTool.definition.outputSchema.properties?.data).toEqual({});

    const exportTool = compiled.tools.find((t) => t.toolKey === 'start_export')!;
    expect((exportTool.transportSpec as unknown as OpenApiTransportSpec).supports202).toBe(true);
    expect((exportTool.transportSpec as unknown as OpenApiTransportSpec).hasResponseDataSchema).toBe(false);
    expect(exportTool.definition.outputSchema.properties?.data).toEqual({});

    // OpenAPI 3.1.0 JSON spec with type arrays & HEAD method
    const json31Spec = JSON.stringify({
      openapi: '3.1.0',
      info: { title: 'V31', version: '2.0.0' },
      paths: {
        '/health': {
          head: {
            operationId: 'headHealth',
            responses: { '200': { description: 'OK' } },
          },
        },
        '/notes': {
          patch: {
            operationId: 'patchNote',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      title: { type: ['string', 'null'] },
                    },
                  },
                },
              },
            },
            responses: {
              '200': {
                description: 'Updated',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: { ok: { type: 'boolean' }, note: { type: ['string', 'null'] } },
                      required: ['ok'],
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const compiled31 = compileOpenApi(json31Spec, {
      slug: 'notes_v31',
      baseUrl: new URL('https://notes.example.com'),
    });
    expect(compiled31.tools).toHaveLength(2);
    const headTool = compiled31.tools.find((t) => t.toolKey === 'head_health')!;
    expect(headTool.definition.sideEffect).toBe('read');
    expect(headTool.definition.riskLevel).toBe('low');
    expect((headTool.transportSpec as unknown as OpenApiTransportSpec).baseUrl).toBe(
      'https://notes.example.com',
    );
    const patchTool = compiled31.tools.find((t) => t.toolKey === 'patch_note')!;
    expect(patchTool.definition.sideEffect).toBe('write');
    expect(patchTool.definition.riskLevel).toBe('medium');
    expect((patchTool.transportSpec as unknown as OpenApiTransportSpec).hasResponseDataSchema).toBe(true);
  });

  it('validates slug, baseUrl egress policy, and forbids any query param on OpenAPI baseUrl', () => {
    const minSpec = JSON.stringify({
      openapi: '3.0.3',
      paths: { '/ping': { get: { responses: { '200': { description: 'ok' } } } } },
    });

    expect(() =>
      compileOpenApi(minSpec, { slug: 'github', baseUrl: HTTPS_BASE_URL }),
    ).toThrow();
    expect(() =>
      compileOpenApi(minSpec, { slug: 'ext', baseUrl: HTTPS_BASE_URL }),
    ).toThrow();
    expect(() =>
      compileOpenApi(minSpec, { slug: 'BadSlug', baseUrl: HTTPS_BASE_URL }),
    ).toThrow();

    // Private IP / plaintext http blocked by validateConnectorUrl
    expect(() =>
      compileOpenApi(minSpec, { slug: 'crm', baseUrl: new URL('https://169.254.169.254/v1') }),
    ).toThrowError(StepError);
    expect(() =>
      compileOpenApi(minSpec, { slug: 'crm', baseUrl: new URL('http://api.example.com/v1') }),
    ).toThrowError(StepError);

    // Any query param on OpenAPI baseUrl forbidden without leaking query secret
    let err: unknown;
    try {
      compileOpenApi(minSpec, {
        slug: 'crm',
        baseUrl: new URL('https://api.example.com/v1?tenant=super-secret-val'),
      });
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(StepError);
    expect((err as StepError).code).toBe('CONNECTOR_URL_SECRET_FORBIDDEN');
    expect((err as StepError).details?.requestSent).toBe(false);
    expect(JSON.stringify(err)).not.toContain('super-secret-val');
  });

  it('P2-02: rejects custom/unsafe YAML tags, !!binary, !!timestamp, !!merge, << merge keys, duplicate keys, unsafe keys, and alias bombs BEFORE toJS', () => {
    const invalidYamlSpecs: Array<{ name: string; yaml: string }> = [
      {
        name: 'custom tag !custom',
        yaml: `
openapi: 3.0.3
x-bad: !custom hi
paths: {}
`,
      },
      {
        name: '!!binary tag',
        yaml: `
openapi: 3.0.3
x-bad: !!binary eA==
paths: {}
`,
      },
      {
        name: '!!timestamp tag',
        yaml: `
openapi: 3.0.3
x-bad: !!timestamp 2026-01-01
paths: {}
`,
      },
      {
        name: '!!merge tag',
        yaml: `
openapi: 3.0.3
x-bad: !!merge {}
paths: {}
`,
      },
      {
        name: 'YAML 1.1 << merge key',
        yaml: `
openapi: 3.0.3
x-base: &base
  summary: base
paths:
  /items:
    get:
      <<: *base
      responses:
        200:
          description: ok
`,
      },
      {
        name: '!!set tag',
        yaml: `
openapi: 3.0.3
x-bad: !!set
  ? item1
paths: {}
`,
      },
      {
        name: '!!omap tag',
        yaml: `
openapi: 3.0.3
x-bad: !!omap
  - a: 1
paths: {}
`,
      },
      {
        name: '!!pairs tag',
        yaml: `
openapi: 3.0.3
x-bad: !!pairs
  - a: 1
paths: {}
`,
      },
      {
        name: '!!js/function tag',
        yaml: `
openapi: 3.0.3
x-bad: !!js/function "function() { return 1; }"
paths: {}
`,
      },
      {
        name: '%YAML 1.1 directive',
        yaml: `%YAML 1.1
---
openapi: 3.0.3
paths: {}
`,
      },
      {
        name: 'duplicate keys in same YAML map',
        yaml: `
openapi: 3.0.3
paths:
  /a:
    get:
      responses:
        200:
          description: first
  /a:
    get:
      responses:
        200:
          description: second
`,
      },
      {
        name: 'type-coerced duplicate keys (200 and "200")',
        yaml: `
openapi: 3.0.3
paths:
  /a:
    get:
      responses:
        200:
          description: num
        "200":
          description: str
`,
      },
      {
        name: 'unsafe key __proto__',
        yaml: `
openapi: 3.0.3
paths: {}
components:
  schemas:
    Evil:
      type: object
      properties:
        __proto__:
          type: string
`,
      },
      {
        name: 'unsafe key constructor',
        yaml: `{"openapi":"3.0.3","paths":{},"constructor":{"pollute":true}}`,
      },
      {
        name: 'unsafe key prototype',
        yaml: `
openapi: 3.0.3
paths: {}
prototype:
  bad: 1
`,
      },
      {
        name: 'alias count exceeding maxAliasCount: 50',
        yaml: `
openapi: 3.0.3
x-anchor: &anchor_val
  a: 1
x-aliases:
${Array.from({ length: MAX_OPENAPI_ALIAS_COUNT + 1 }, (_, idx) => `  k${idx}: *anchor_val`).join('\n')}
paths: {}
`,
      },
      {
        name: 'circular YAML alias',
        yaml: `
openapi: 3.0.3
x-cycle: &cyc
  self: *cyc
paths: {}
`,
      },
      {
        name: 'non-finite YAML float (.inf)',
        yaml: `
openapi: 3.0.3
x-inf: .inf
paths: {}
`,
      },
    ];

    for (const tc of invalidYamlSpecs) {
      let caught: unknown;
      try {
        compileOpenApi(tc.yaml, { slug: 'crm', baseUrl: HTTPS_BASE_URL });
      } catch (err) {
        caught = err;
      }
      expect(caught, `Expected '${tc.name}' to be rejected`).toBeInstanceOf(StepError);
      const stepErr = caught as StepError;
      expect(stepErr.category).toBe('VALIDATION');
      expect(stepErr.retryable).toBe(false);
      expect(stepErr.details?.requestSent).toBe(false);
    }

    // Standard JSON core tags & bounded aliases (<= 50) remain allowed
    const validCoreTags = `
openapi: !!str 3.0.3
info: !!map
  title: !!str Core
  version: !!str 1.0
x-shared: &shared_desc
  type: string
paths:
  /ping:
    get:
      parameters:
        - name: q
          in: query
          schema: *shared_desc
      responses:
        200:
          description: !!str OK
          content:
            application/json:
              schema:
                type: !!str object
                properties:
                  ok:
                    type: !!str boolean
                  n:
                    type: !!str integer
`;
    const okRes = compileOpenApi(validCoreTags, { slug: 'crm', baseUrl: HTTPS_BASE_URL });
    expect(okRes.tools).toHaveLength(1);
  });

  it('rejects specs > 1 MB, raw depth > 20, expanded depth > 20, > 500 local $ref expansions, and circular $ref', () => {
    // 1. > 1 MB raw source
    const oversized = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Big', version: '1.0', padding: 'x'.repeat(MAX_OPENAPI_SPEC_BYTES + 100) },
      paths: {},
    });
    expect(Buffer.byteLength(oversized, 'utf8')).toBeGreaterThan(MAX_OPENAPI_SPEC_BYTES);
    expect(() => compileOpenApi(oversized, { slug: 'crm', baseUrl: HTTPS_BASE_URL })).toThrowError(StepError);

    // 2. Raw depth > 20 before $ref expansion (including extreme bracket nesting)
    const tooDeepRaw = JSON.stringify({
      openapi: '3.0.3',
      xDeep: makeNestedObject(MAX_OPENAPI_DEPTH + 1, 'leaf'),
      paths: {},
    });
    expect(() => compileOpenApi(tooDeepRaw, { slug: 'crm', baseUrl: HTTPS_BASE_URL })).toThrowError(StepError);

    const extremeBrackets = `{"openapi":"3.0.3","paths":{},"x":${'['.repeat(500)}${']'.repeat(500)}}`;
    expect(() =>
      compileOpenApi(extremeBrackets, { slug: 'crm', baseUrl: HTTPS_BASE_URL }),
    ).toThrowError(StepError);

    // 3. Expanded depth > 20 after $ref expansion (each piece shallow, combined > 20)
    const tooDeepExpanded = JSON.stringify({
      openapi: '3.0.3',
      paths: {
        '/deep': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/PartA' },
                  },
                },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          PartA: makeNestedObject(8, { $ref: '#/components/schemas/PartB' }),
          PartB: makeNestedObject(8, { type: 'string' }),
        },
      },
    });
    expect(() =>
      compileOpenApi(tooDeepExpanded, { slug: 'crm', baseUrl: HTTPS_BASE_URL }),
    ).toThrowError(StepError);

    // 4. Local $ref expansion bomb (> 500 local $ref expansions via binary DAG)
    // L0 has 2 refs -> L1 has 2 refs -> ... -> L8 -> 510 total expansions > 500
    const schemas: Record<string, unknown> = { Leaf: { type: 'string' } };
    for (let level = 1; level <= 9; level++) {
      const prev = level === 1 ? 'Leaf' : `Level${level - 1}`;
      schemas[`Level${level}`] = {
        anyOf: [{ $ref: `#/components/schemas/${prev}` }, { $ref: `#/components/schemas/${prev}` }],
      };
    }
    const refBombSpec = JSON.stringify({
      openapi: '3.0.3',
      paths: {
        '/bomb': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/Level9' },
                  },
                },
              },
            },
          },
        },
      },
      components: { schemas },
    });
    expect(() => compileOpenApi(refBombSpec, { slug: 'crm', baseUrl: HTTPS_BASE_URL })).toThrowError(StepError);

    // Verify <= 500 boundary succeeds for realistic $ref reuse
    const okSchemas: Record<string, unknown> = { Item: { type: 'object', properties: { id: { type: 'string' } } } };
    const okPaths: Record<string, unknown> = {};
    for (let i = 0; i < 10; i++) {
      okPaths[`/r${i}`] = {
        get: {
          operationId: `getR${i}`,
          responses: {
            '200': {
              description: 'ok',
              content: { 'application/json': { schema: { $ref: '#/components/schemas/Item' } } },
            },
          },
        },
      };
    }
    expect(MAX_OPENAPI_LOCAL_REF_EXPANSIONS).toBe(500);
    expect(() =>
      compileOpenApi(JSON.stringify({ openapi: '3.0.3', paths: okPaths, components: { schemas: okSchemas } }), {
        slug: 'crm',
        baseUrl: HTTPS_BASE_URL,
      }),
    ).not.toThrow();

    // 5. Circular $ref chain (both referenced and in components)
    const circularSpec = JSON.stringify({
      openapi: '3.0.3',
      paths: {
        '/tree': {
          get: {
            responses: {
              '200': {
                description: 'ok',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/NodeA' } } },
              },
            },
          },
        },
      },
      components: {
        schemas: {
          NodeA: { type: 'object', properties: { next: { $ref: '#/components/schemas/NodeB' } } },
          NodeB: { type: 'object', properties: { back: { $ref: '#/components/schemas/NodeA' } } },
        },
      },
    });
    expect(() => compileOpenApi(circularSpec, { slug: 'crm', baseUrl: HTTPS_BASE_URL })).toThrowError(StepError);
  });

  it('hard-rejects ANY external/remote $ref (http, https, file, relative) with remoteRefRequests === 0', async () => {
    let remoteRefRequests = 0;
    const server = http.createServer((_req, res) => {
      remoteRefRequests++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ type: 'string' }));
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    cleanups.push(
      () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => (err ? reject(err) : resolve()));
        }),
    );

    const addr = server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    const localBase = new URL(`http://127.0.0.1:${addr.port}`);

    const externalRefs = [
      `http://127.0.0.1:${addr.port}/remote-schema.json`,
      'https://attacker.example.com/schema.json#/Foo',
      'file:///etc/passwd',
      './common.yaml#/components/schemas/Item',
      '../secrets.json',
    ];

    for (const ref of externalRefs) {
      const spec = JSON.stringify({
        openapi: '3.0.3',
        paths: {
          '/items': {
            get: {
              responses: {
                '200': {
                  description: 'ok',
                  content: { 'application/json': { schema: { $ref: ref } } },
                },
              },
            },
          },
        },
      });

      expect(() =>
        compileOpenApi(spec, {
          slug: 'crm',
          baseUrl: localBase,
          addressPolicy: SANDBOX_LOOPBACK_POLICY,
        }),
      ).toThrowError(StepError);
    }

    expect(remoteRefRequests).toBe(0);
  });

  it('forbids security-sensitive header parameters (case-insensitive) at path or operation level and rejects invalid OpenAPI versions', () => {
    const forbiddenHeaders = [
      'Authorization',
      'authorization',
      'Host',
      'HOST',
      'Cookie',
      'cookie',
      'Content-Length',
      'Transfer-Encoding',
      'Connection',
      'X-Forwarded-For',
      'x-forwarded-host',
      'X-Forwarded-Proto',
    ];

    for (const headerName of forbiddenHeaders) {
      const specOpLevel = JSON.stringify({
        openapi: '3.0.3',
        paths: {
          '/items': {
            get: {
              parameters: [{ name: headerName, in: 'header', schema: { type: 'string' } }],
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      });
      expect(
        () => compileOpenApi(specOpLevel, { slug: 'crm', baseUrl: HTTPS_BASE_URL }),
        `Expected header '${headerName}' at operation level to be rejected`,
      ).toThrowError(StepError);

      const specPathLevel = JSON.stringify({
        openapi: '3.0.3',
        paths: {
          '/items': {
            parameters: [{ name: headerName, in: 'header', schema: { type: 'string' } }],
            get: {
              responses: { '200': { description: 'ok' } },
            },
          },
        },
      });
      expect(
        () => compileOpenApi(specPathLevel, { slug: 'crm', baseUrl: HTTPS_BASE_URL }),
        `Expected header '${headerName}' at path level to be rejected`,
      ).toThrowError(StepError);
    }

    // Unsupported OpenAPI / Swagger versions
    for (const badVersion of ['2.0', '3.2.0', '4.0.0', '']) {
      expect(() =>
        compileOpenApi(JSON.stringify({ openapi: badVersion, paths: {} }), {
          slug: 'crm',
          baseUrl: HTTPS_BASE_URL,
        }),
      ).toThrowError(StepError);
    }
    expect(() =>
      compileOpenApi(JSON.stringify({ swagger: '2.0', paths: {} }), {
        slug: 'crm',
        baseUrl: HTTPS_BASE_URL,
      }),
    ).toThrowError(StepError);
  });

  it('generates unique valid toolKeys and caps compilation at 60 operations with truncated: true', () => {
    const paths: Record<string, unknown> = {};
    for (let i = 0; i < MAX_OPENAPI_OPERATIONS + 5; i++) {
      paths[`/items-${i}`] = {
        get: {
          // Intentionally force duplicate/weird operationIds on the first few
          operationId: i < 3 ? '123-Duplicate.Op!' : undefined,
          responses: { '200': { description: 'ok' } },
        },
      };
    }

    const res = compileOpenApi(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'ManyOps', version: '1.0.0' },
        paths,
      }),
      { slug: 'crm', baseUrl: HTTPS_BASE_URL },
    );

    expect(res.truncated).toBe(true);
    expect(res.tools).toHaveLength(MAX_OPENAPI_OPERATIONS);

    const seenKeys = new Set<string>();
    for (const tool of res.tools) {
      expect(tool.toolKey).toMatch(/^[a-z][a-z0-9_]{1,63}$/);
      expect(seenKeys.has(tool.toolKey)).toBe(false);
      seenKeys.add(tool.toolKey);
      expect(tool.definition.name).toBe(`ext.crm.${tool.toolKey}`);
    }

    expect(crypto.createHash('sha256').update('x').digest('hex')).toHaveLength(64);
  });

  it('P2-01: normalizes nullable enum, const, and oneOf, and safely flattens allOf only for disjoint object branches', () => {
    const spec = JSON.stringify({
      openapi: '3.0.3',
      info: { title: 'Schema Edge Cases', version: '1.0.0' },
      paths: {
        '/cancellations': {
          post: {
            operationId: 'cancelOrder',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      cancelReason: {
                        type: 'string',
                        enum: ['fraud', 'user_request'],
                        nullable: true,
                      },
                      untypedNullableEnum: {
                        enum: ['a', 'b'],
                        nullable: true,
                      },
                      apiVersion: {
                        type: 'string',
                        const: 'v1',
                        nullable: true,
                      },
                      refValue: {
                        oneOf: [{ type: 'string' }, { type: 'integer' }],
                        nullable: true,
                      },
                      disjointPayload: {
                        allOf: [
                          {
                            type: 'object',
                            additionalProperties: false,
                            properties: { a: { type: 'string' } },
                            required: ['a'],
                          },
                          {
                            type: 'object',
                            properties: { b: { type: 'string' } },
                          },
                        ],
                      },
                      overlappingPayload: {
                        allOf: [
                          {
                            type: 'object',
                            properties: { code: { type: 'string', minLength: 3 } },
                            required: ['code'],
                          },
                          {
                            type: 'object',
                            properties: { code: { type: 'string', maxLength: 5 } },
                          },
                        ],
                      },
                      schemaAddlPropsAllOf: {
                        allOf: [
                          {
                            type: 'object',
                            properties: { tag: { type: 'string' } },
                            additionalProperties: { type: 'integer' },
                          },
                          {
                            type: 'object',
                            properties: { label: { type: 'string' } },
                          },
                        ],
                      },
                      minPropsAllOf: {
                        allOf: [
                          { type: 'object', minProperties: 1, properties: { x: { type: 'string' } } },
                          { type: 'object', properties: { y: { type: 'string' } } },
                        ],
                      },
                    },
                  },
                },
              },
            },
            responses: {
              '201': {
                description: 'Created',
                content: {
                  'application/json': {
                    schema: {
                      type: 'object',
                      properties: {
                        cancelReason: {
                          type: 'string',
                          enum: ['fraud', 'user_request'],
                          nullable: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    });

    const compiled = compileOpenApi(spec, { slug: 'edge', baseUrl: HTTPS_BASE_URL });
    const tool = compiled.tools.find((t) => t.toolKey === 'cancel_order')!;
    const props = tool.definition.inputSchema.properties as Record<string, JSONSchema>;

    // 1. nullable + enum keeps null in both type and enum
    expect(props.cancelReason).toEqual({
      type: ['string', 'null'],
      enum: ['fraud', 'user_request', null],
    });
    expect(validateSchemaValue(null, props.cancelReason!, 'cancelReason', 'resolved')).toBeNull();
    expect(validateSchemaValue('fraud', props.cancelReason!, 'cancelReason', 'resolved')).toBeNull();
    expect(validateSchemaValue('invalid_reason', props.cancelReason!, 'cancelReason', 'resolved')).not.toBeNull();

    expect(validateSchemaValue(null, props.untypedNullableEnum!, 'untypedNullableEnum', 'resolved')).toBeNull();
    expect(validateSchemaValue('a', props.untypedNullableEnum!, 'untypedNullableEnum', 'resolved')).toBeNull();
    expect(validateSchemaValue('z', props.untypedNullableEnum!, 'untypedNullableEnum', 'resolved')).not.toBeNull();

    // 2. nullable + const wraps in anyOf BEFORE mutating type
    expect(validateSchemaValue('v1', props.apiVersion!, 'apiVersion', 'resolved')).toBeNull();
    expect(validateSchemaValue(null, props.apiVersion!, 'apiVersion', 'resolved')).toBeNull();
    expect(validateSchemaValue('v2', props.apiVersion!, 'apiVersion', 'resolved')).not.toBeNull();

    // 3. nullable + oneOf preserves oneOf inside anyOf
    expect(props.refValue).toEqual({
      anyOf: [
        { oneOf: [{ type: 'string' }, { type: 'integer' }] },
        { type: 'null' },
      ],
    });

    // 4. Disjoint object allOf flattens AND preserves additionalProperties: false
    expect(props.disjointPayload).toEqual({
      type: 'object',
      properties: {
        a: { type: 'string' },
        b: { type: 'string' },
      },
      required: ['a'],
      additionalProperties: false,
    });
    expect(
      validateSchemaValue({ a: 'ok', b: 'two' }, props.disjointPayload!, 'disjointPayload', 'resolved'),
    ).toBeNull();
    expect(
      validateSchemaValue(
        { a: 'ok', unapprovedExtra: 'bypass' },
        props.disjointPayload!,
        'disjointPayload',
        'resolved',
      ),
    ).not.toBeNull();

    // 5. Overlapping / schema-valued additionalProperties / minProperties allOf stay unflattened
    expect(Array.isArray(props.overlappingPayload?.allOf)).toBe(true);
    expect(props.overlappingPayload?.allOf).toHaveLength(2);
    expect(Array.isArray(props.schemaAddlPropsAllOf?.allOf)).toBe(true);
    expect(Array.isArray(props.minPropsAllOf?.allOf)).toBe(true);
  });

  it('P2-02a: allows non-secret query param "key" while rejecting forbidden secret query params at compile time', () => {
    const allowedKeySpec = JSON.stringify({
      openapi: '3.0.3',
      paths: {
        '/projects': {
          get: {
            operationId: 'listProjects',
            parameters: [{ name: 'key', in: 'query', required: false, schema: { type: 'string' } }],
            responses: { '200': { description: 'OK' } },
          },
        },
      },
    });
    const compiledOk = compileOpenApi(allowedKeySpec, { slug: 'proj', baseUrl: HTTPS_BASE_URL });
    expect(compiledOk.tools).toHaveLength(1);
    expect(compiledOk.skippedOperations).toEqual([]);

    for (const badParam of ['api_key', 'token', 'secret', 'sig', 'auth', 'Access-Token']) {
      for (const level of ['operation', 'path'] as const) {
        const spec = JSON.stringify({
          openapi: '3.0.3',
          paths: {
            '/projects': {
              ...(level === 'path'
                ? { parameters: [{ name: badParam, in: 'query', schema: { type: 'string' } }] }
                : {}),
              get: {
                ...(level === 'operation'
                  ? { parameters: [{ name: badParam, in: 'query', schema: { type: 'string' } }] }
                  : {}),
                responses: { '200': { description: 'OK' } },
              },
            },
          },
        });

        let caught: unknown;
        try {
          compileOpenApi(spec, { slug: 'proj', baseUrl: HTTPS_BASE_URL });
        } catch (err) {
          caught = err;
        }
        expect(caught, `Expected ${badParam} at ${level} level to throw`).toBeInstanceOf(StepError);
        expect(caught).toMatchObject({
          category: 'VALIDATION',
          code: 'FORBIDDEN_OPENAPI_QUERY_PARAM',
          details: { requestSent: false, code: 'FORBIDDEN_OPENAPI_QUERY_PARAM', paramName: badParam },
        });
      }
    }
  });

  it('P2-02c: skips non-JSON required requestBody without burning tool slots/keys, compiles schemaless JSON bodies, and records skippedOperations', () => {
    const paths: Record<string, unknown> = {
      '/upload': {
        post: {
          operationId: 'listItems', // intentionally collides with GET /items if not skipped before toolKey allocation
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: { type: 'object', properties: { file: { type: 'string' } } },
              },
            },
          },
          responses: { '200': { description: 'Uploaded' } },
        },
      },
      '/raw-json': {
        post: {
          operationId: 'postRawJson',
          requestBody: {
            required: true,
            content: {
              'application/json': {},
            },
          },
          responses: { '200': { description: 'Accepted' } },
        },
      },
    };
    for (let i = 0; i < MAX_OPENAPI_OPERATIONS - 1; i++) {
      paths[`/items-${i}`] = {
        get: {
          operationId: i === 0 ? 'listItems' : `listItems${i}`,
          responses: { '200': { description: 'ok' } },
        },
      };
    }

    const compiled = compileOpenApi(
      JSON.stringify({
        openapi: '3.0.3',
        info: { title: 'Uploads + 60 JSON Ops', version: '1.0.0' },
        paths,
      }),
      { slug: 'files', baseUrl: HTTPS_BASE_URL },
    );

    const expectedSkipped: OpenApiSkippedOperation[] = [
      {
        method: 'POST',
        pathTemplate: '/upload',
        reason: 'UNSUPPORTED_REQUEST_BODY_MEDIA_TYPE',
      },
    ];
    expect(compiled.skippedOperations).toEqual(expectedSkipped);
    expect(compiled.truncated).toBe(false);
    expect(compiled.tools).toHaveLength(MAX_OPENAPI_OPERATIONS);
    expect(compiled.tools.find((t) => t.toolKey === 'list_items')).toBeDefined();
    expect(compiled.tools.find((t) => t.toolKey === 'post_raw_json')).toBeDefined();
  });
});
