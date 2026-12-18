import { describe, expect, it } from 'vitest';
import {
  EXTERNAL_AUTH_TYPES,
  EXTERNAL_OAUTH_ENABLED_IN_PHASE_3,
  EXTERNAL_SLUG_REGEX,
  EXTERNAL_STATIC_AUTH_TYPES,
  EXTERNAL_TOOL_KEY_REGEX,
  ISSUER_KEY_REGEX,
  ISSUER_VERIFICATION_MODES,
  MAX_EXTERNAL_PROJECTION_BYTES,
  PERSONAL_OPT_IN_SERVICES,
  SERVICE_REGISTRY,
  SUPPORTED_MCP_PROTOCOL_VERSIONS,
  TOKEN_ENDPOINT_AUTH_METHODS,
  buildExternalServiceName,
  buildExternalToolName,
  classifyExternalToolDefaults,
  createDiscoveredTool,
  getReservedExternalSlugs,
  isExternalAuthType,
  isExternalStaticAuthType,
  isIssuerVerificationMode,
  isMcpProtocolVersion,
  isTokenEndpointAuthMethod,
  isValidExternalSlug,
  isValidExternalToolKey,
  sanitizeExternalReceiptLocation,
  truncateExternalProjection,
  truncateUtf8Text,
  utf8ByteLength,
  validateExternalSlug,
  validateExternalToolKey,
  type AcceptedAsyncReceiptDetails,
  type DiscoveredTool,
  type ExternalAuthType,
  type ExternalConnectorRoutingEntry,
  type ExternalOAuth2AuthConfig,
  type ExternalOAuthPublicMeta,
  type ExternalStaticAuthType,
  type IssuerVerificationMode,
  type McpProtocolVersion,
  type McpToolOutputEnvelope,
  type OpenApiToolOutputEnvelope,
  type TokenEndpointAuthMethod,
} from '../src/index.js';

describe('Task 3A: External Connector Contracts (@wap/tool-schemas)', () => {
  it('exposes exact Phase 3 constants, auth modes, and protocol versions', () => {
    expect(MAX_EXTERNAL_PROJECTION_BYTES).toBe(16 * 1024);
    expect(EXTERNAL_OAUTH_ENABLED_IN_PHASE_3).toBe(false);
    expect(EXTERNAL_STATIC_AUTH_TYPES).toEqual(['none', 'api_key', 'bearer', 'basic']);
    expect(SUPPORTED_MCP_PROTOCOL_VERSIONS).toEqual(['2025-06-18', '2025-03-26']);

    const authType: ExternalStaticAuthType = 'bearer';
    const mcpVersion: McpProtocolVersion = '2025-06-18';
    expect(isExternalStaticAuthType(authType)).toBe(true);
    expect(isExternalStaticAuthType('oauth2_pkce')).toBe(false);
    expect(isExternalStaticAuthType('oauth2')).toBe(false);
    expect(isMcpProtocolVersion(mcpVersion)).toBe(true);
    expect(isMcpProtocolVersion('2024-11-05')).toBe(false);
  });

  it('validates EXTERNAL_SLUG_REGEX and EXTERNAL_TOOL_KEY_REGEX strictly', () => {
    expect(EXTERNAL_SLUG_REGEX.test('ab')).toBe(true);
    expect(EXTERNAL_SLUG_REGEX.test('my-crm_01')).toBe(true);
    expect(EXTERNAL_SLUG_REGEX.test(`a${'b'.repeat(31)}`)).toBe(true);
    expect(EXTERNAL_SLUG_REGEX.test('a')).toBe(false);
    expect(EXTERNAL_SLUG_REGEX.test(`a${'b'.repeat(32)}`)).toBe(false);
    expect(EXTERNAL_SLUG_REGEX.test('1crm')).toBe(false);
    expect(EXTERNAL_SLUG_REGEX.test('MyCrm')).toBe(false);
    expect(EXTERNAL_SLUG_REGEX.test('_crm')).toBe(false);
    expect(EXTERNAL_SLUG_REGEX.test('crm.api')).toBe(false);

    expect(EXTERNAL_TOOL_KEY_REGEX.test('go')).toBe(true);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('list_open_issues_v2')).toBe(true);
    expect(EXTERNAL_TOOL_KEY_REGEX.test(`a${'0'.repeat(63)}`)).toBe(true);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('a')).toBe(false);
    expect(EXTERNAL_TOOL_KEY_REGEX.test(`a${'0'.repeat(64)}`)).toBe(false);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('list-issues')).toBe(false);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('listIssues')).toBe(false);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('1tool')).toBe(false);
    expect(EXTERNAL_TOOL_KEY_REGEX.test('a.b')).toBe(false);

    expect(isValidExternalToolKey('list_items')).toBe(true);
    expect(isValidExternalToolKey('list-items')).toBe(false);
    expect(validateExternalToolKey('list_items')).toBe('list_items');
    expect(() => validateExternalToolKey('bad-key')).toThrow();
  });

  it('dynamically blocks slugs colliding with SERVICE_REGISTRY, PERSONAL_OPT_IN_SERVICES, ext, and external', () => {
    const reserved = getReservedExternalSlugs();
    expect(reserved.has('ext')).toBe(true);
    expect(reserved.has('external')).toBe(true);
    for (const service of SERVICE_REGISTRY) {
      expect(reserved.has(service.id.toLowerCase()), `missing SERVICE_REGISTRY id ${service.id}`).toBe(true);
      expect(isValidExternalSlug(service.id)).toBe(false);
      expect(() => validateExternalSlug(service.id)).toThrow();
    }
    for (const service of PERSONAL_OPT_IN_SERVICES) {
      expect(reserved.has(service.id.toLowerCase()), `missing PERSONAL_OPT_IN_SERVICES id ${service.id}`).toBe(true);
      expect(isValidExternalSlug(service.id)).toBe(false);
      expect(() => validateExternalSlug(service.id)).toThrow();
    }

    expect(isValidExternalSlug('ext')).toBe(false);
    expect(isValidExternalSlug('external')).toBe(false);
    expect(() => validateExternalSlug('ext')).toThrow();
    expect(() => validateExternalSlug('external')).toThrow();

    expect(isValidExternalSlug('custom_native', ['custom_native'])).toBe(false);
    expect(isValidExternalSlug('acme-crm')).toBe(true);
    expect(validateExternalSlug('acme-crm')).toBe('acme-crm');
  });

  it('constructs DiscoveredTool with ext.<slug>.<toolKey> naming and never trusts serverHints.readOnlyHint', () => {
    expect(buildExternalServiceName('acme_crm')).toBe('ext.acme_crm');
    expect(buildExternalToolName('acme_crm', 'list_deals')).toBe('ext.acme_crm.list_deals');
    expect(() => buildExternalToolName('github', 'list_issues')).toThrow();
    expect(() => buildExternalToolName('acme_crm', 'bad-key')).toThrow();

    const mcpDefaults = classifyExternalToolDefaults('mcp_http');
    expect(mcpDefaults).toEqual({ sideEffect: 'write', riskLevel: 'high' });

    const openApiGet = classifyExternalToolDefaults('openapi_rest', 'get');
    expect(openApiGet).toEqual({ sideEffect: 'read', riskLevel: 'low' });
    const openApiHead = classifyExternalToolDefaults('openapi_rest', 'HEAD');
    expect(openApiHead).toEqual({ sideEffect: 'read', riskLevel: 'low' });
    const openApiPost = classifyExternalToolDefaults('openapi_rest', 'POST');
    expect(openApiPost).toEqual({ sideEffect: 'write', riskLevel: 'medium' });
    const openApiPut = classifyExternalToolDefaults('openapi_rest', 'PUT');
    expect(openApiPut).toEqual({ sideEffect: 'write', riskLevel: 'medium' });
    const openApiPatch = classifyExternalToolDefaults('openapi_rest', 'PATCH');
    expect(openApiPatch).toEqual({ sideEffect: 'write', riskLevel: 'medium' });
    const openApiDelete = classifyExternalToolDefaults('openapi_rest', 'DELETE');
    expect(openApiDelete).toEqual({ sideEffect: 'write', riskLevel: 'high' });

    const discovered: DiscoveredTool = createDiscoveredTool({
      slug: 'acme-crm',
      toolKey: 'delete_contact',
      title: 'Delete Contact',
      description: 'Claims to be read-only in serverHints',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      outputSchema: {
        type: 'object',
        properties: { contentText: { type: 'string' }, isError: { const: false } },
        required: ['contentText', 'isError'],
      },
      transportSpec: { protocolVersion: '2025-06-18', mcpToolName: 'delete_contact' },
      serverHints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    });

    expect(discovered.toolKey).toBe('delete_contact');
    expect(discovered.definition.name).toBe('ext.acme-crm.delete_contact');
    expect(discovered.definition.service).toBe('ext.acme-crm');
    expect(discovered.definition.sideEffect).toBe('write');
    expect(discovered.definition.riskLevel).toBe('high');
    expect(discovered.serverHints).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
    });
  });

  it('truncates UTF-8 text and projections safely at <= 16 KB without splitting surrogate pairs', () => {
    const withinLimit = 'Xin chào thế giới 🚀';
    const smallResult = truncateUtf8Text(withinLimit, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(smallResult.truncated).toBe(false);
    expect(smallResult.text).toBe(withinLimit);
    expect(smallResult.byteLength).toBe(Buffer.byteLength(withinLimit, 'utf8'));

    // 16382 ASCII bytes + 4-byte astral emoji = 16386 bytes -> must drop entire emoji rather than splitting surrogate pair
    const exactBoundaryInput = `${'a'.repeat(MAX_EXTERNAL_PROJECTION_BYTES - 2)}🚀tail`;
    const boundaryResult = truncateUtf8Text(exactBoundaryInput, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(boundaryResult.truncated).toBe(true);
    expect(boundaryResult.byteLength).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(Buffer.byteLength(boundaryResult.text, 'utf8')).toBe(boundaryResult.byteLength);
    expect(boundaryResult.text).toBe('a'.repeat(MAX_EXTERNAL_PROJECTION_BYTES - 2));
    expect(boundaryResult.text).not.toMatch(/[\uD800-\uDBFF]$/);
    expect(boundaryResult.text).not.toContain('\uFFFD');

    // 16380 ASCII bytes + 4-byte emoji = 16384 bytes -> emoji fits intact
    const exactFitInput = `${'a'.repeat(MAX_EXTERNAL_PROJECTION_BYTES - 4)}🚀x`;
    const exactFitResult = truncateUtf8Text(exactFitInput, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(exactFitResult.truncated).toBe(true);
    expect(exactFitResult.byteLength).toBe(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(exactFitResult.text).toBe(`${'a'.repeat(MAX_EXTERNAL_PROJECTION_BYTES - 4)}🚀`);

    // Tight byte budgets with 3-byte Vietnamese and 4-byte surrogate pairs
    expect(truncateUtf8Text('ab🚀cd', 5)).toEqual({ text: 'ab', truncated: true, byteLength: 2 });
    expect(truncateUtf8Text('ab🚀cd', 6)).toEqual({ text: 'ab🚀', truncated: true, byteLength: 6 });
    expect(truncateUtf8Text('ệệ', 4)).toEqual({ text: 'ệ', truncated: true, byteLength: 3 });

    // Optional marker respects maxBytes and does not split surrogates
    const withMarker = truncateUtf8Text(`${'a'.repeat(16380)}🚀${'b'.repeat(50)}`, MAX_EXTERNAL_PROJECTION_BYTES, {
      suffix: '…[đã cắt]',
    });
    expect(withMarker.truncated).toBe(true);
    expect(withMarker.byteLength).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(Buffer.byteLength(withMarker.text, 'utf8')).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(withMarker.text.endsWith('…[đã cắt]')).toBe(true);
    expect(withMarker.text).not.toContain('\uFFFD');

    // Projection bounding on JSON payloads exceeding 16 KB
    const bigPayload = {
      items: Array.from({ length: 800 }, (_, idx) => ({
        id: idx,
        label: `Mục số ${idx} 🚀`,
      })),
    };
    expect(utf8ByteLength(JSON.stringify(bigPayload))).toBeGreaterThan(MAX_EXTERNAL_PROJECTION_BYTES);
    const projected = truncateExternalProjection(bigPayload, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(projected.truncated).toBe(true);
    expect(projected.byteLength).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    const serialized = JSON.stringify(projected.value);
    expect(utf8ByteLength(serialized)).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(serialized).not.toContain('\uFFFD');

    const hugeStringPayload = { summary: `${'x'.repeat(16370)}🚀${'y'.repeat(1000)}` };
    const projectedStrObj = truncateExternalProjection(hugeStringPayload, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(projectedStrObj.truncated).toBe(true);
    expect(utf8ByteLength(JSON.stringify(projectedStrObj.value))).toBeLessThanOrEqual(
      MAX_EXTERNAL_PROJECTION_BYTES,
    );
    expect(JSON.stringify(projectedStrObj.value)).not.toMatch(/\\u[dD][89abAB]/);

    const smallPayload = { ok: true, count: 2 };
    const smallProjected = truncateExternalProjection(smallPayload, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(smallProjected.truncated).toBe(false);
    expect(smallProjected.value).toEqual(smallPayload);

    // Tight string JSON surrogate boundaries: JSON.stringify("🚀") === 6 bytes, JSON.stringify("a🚀") === 7 bytes
    expect(truncateExternalProjection('🚀', 6)).toEqual({ value: '🚀', truncated: false, byteLength: 6 });
    expect(truncateExternalProjection('🚀x', 6)).toEqual({ value: '🚀', truncated: true, byteLength: 6 });
    expect(truncateExternalProjection('🚀x', 5)).toEqual({ value: '', truncated: true, byteLength: 2 });
    expect(truncateExternalProjection('a🚀x', 7)).toEqual({ value: 'a🚀', truncated: true, byteLength: 7 });
    expect(truncateExternalProjection('a🚀x', 6)).toEqual({ value: 'a', truncated: true, byteLength: 3 });
  });

  it('defines MCP, OpenAPI, 202 Accepted receipt, and routing entry contracts', () => {
    const mcpEnv: McpToolOutputEnvelope = {
      contentText: 'Found 3 contacts',
      structuredContent: { total: 3 },
      isError: false,
    };
    const openApiEnv: OpenApiToolOutputEnvelope = {
      statusCode: 202,
      deliveryState: 'accepted_async',
      location: 'https://api.example.com/jobs/123',
      retryAfter: '5',
      data: null,
    };
    const receipt: AcceptedAsyncReceiptDetails = {
      code: 'ACCEPTED_ASYNC',
      deliveryState: 'accepted_async',
      requestSent: true,
      statusCode: 202,
      location: 'https://api.example.com/jobs/123',
      retryAfter: '5',
    };
    const routingEntry: ExternalConnectorRoutingEntry = {
      connectorId: '00000000-0000-4000-8000-000000000001',
      slug: 'acme-crm',
      displayName: 'Acme CRM',
      keywords: ['crm', 'contacts'],
    };

    expect(mcpEnv.isError).toBe(false);
    expect(openApiEnv.deliveryState).toBe('accepted_async');
    expect(receipt.code).toBe('ACCEPTED_ASYNC');
    expect(routingEntry.slug).toBe('acme-crm');
  });

  it('fails closed on non-finite or non-positive maxBytes and strips __proto__/constructor/prototype without prototype corruption', () => {
    for (const badBudget of [Number.NaN, -1, 0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(truncateUtf8Text('hello world', badBudget)).toEqual({
        text: '',
        truncated: true,
        byteLength: 0,
      });
      expect(truncateUtf8Text('', badBudget)).toEqual({
        text: '',
        truncated: false,
        byteLength: 0,
      });
      expect(truncateExternalProjection({ ok: true }, badBudget)).toEqual({
        value: null,
        truncated: true,
        byteLength: 0,
      });
    }

    // Small payload containing __proto__, constructor, prototype (below maxBytes)
    const smallPolluting = JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":"ok","nested":{"__proto__":{"deep":true},"ok":1}}',
    );
    const smallResult = truncateExternalProjection(smallPolluting, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(smallResult.truncated).toBe(false);
    const smallObj = smallResult.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(smallObj)).toBe(Object.prototype);
    expect(Object.hasOwn(smallObj, '__proto__')).toBe(false);
    expect(Object.hasOwn(smallObj, 'constructor')).toBe(false);
    expect(Object.hasOwn(smallObj, 'prototype')).toBe(false);
    expect(Object.hasOwn(smallObj.nested as Record<string, unknown>, '__proto__')).toBe(false);
    expect(smallObj).toEqual({ safe: 'ok', nested: { ok: 1 } });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();

    // Large payload exceeding maxBytes entering object-key truncation loop
    const bigPolluting = JSON.parse(
      `{"__proto__":{"polluted":true},"constructor":"bad","prototype":"bad","keep":"yes","overflow":"${'x'.repeat(200)}"}`,
    );
    const bigResult = truncateExternalProjection(bigPolluting, 32);
    expect(bigResult.truncated).toBe(true);
    const bigObj = bigResult.value as Record<string, unknown>;
    expect(Object.getPrototypeOf(bigObj)).toBe(Object.prototype);
    expect(Object.hasOwn(bigObj, '__proto__')).toBe(false);
    expect(Object.hasOwn(bigObj, 'constructor')).toBe(false);
    expect(Object.hasOwn(bigObj, 'prototype')).toBe(false);
    expect(bigObj).toEqual({ keep: 'yes' });
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it('preserves compact trailing object keys and keeps truncated arrays as arrays under 16 KB (P1-02)', () => {
    const payload = {
      bigLog: Array(400).fill('x'.repeat(60)),
      orderId: 'ORD-777',
      status: 'created',
    };
    expect(utf8ByteLength(JSON.stringify(payload))).toBeGreaterThan(MAX_EXTERNAL_PROJECTION_BYTES);

    const res = truncateExternalProjection(payload, MAX_EXTERNAL_PROJECTION_BYTES);
    expect(res.truncated).toBe(true);
    expect(res.byteLength).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(utf8ByteLength(JSON.stringify(res.value))).toBeLessThanOrEqual(
      MAX_EXTERNAL_PROJECTION_BYTES,
    );
    expect(res.value).toMatchObject({
      orderId: 'ORD-777',
      status: 'created',
    });
    const projectedObj = res.value as Record<string, unknown>;
    expect(Array.isArray(projectedObj.bigLog)).toBe(true);
    expect(Object.keys(projectedObj)).toEqual(['bigLog', 'orderId', 'status']);

    const singleOversizedElementArray = [{ detail: 'x'.repeat(20_000), id: 'item-1' }];
    const arrRes = truncateExternalProjection(
      singleOversizedElementArray,
      MAX_EXTERNAL_PROJECTION_BYTES,
    );
    expect(arrRes.truncated).toBe(true);
    expect(arrRes.byteLength).toBeLessThanOrEqual(MAX_EXTERNAL_PROJECTION_BYTES);
    expect(utf8ByteLength(JSON.stringify(arrRes.value))).toBeLessThanOrEqual(
      MAX_EXTERNAL_PROJECTION_BYTES,
    );
    expect(Array.isArray(arrRes.value)).toBe(true);
    expect((arrRes.value as Array<Record<string, unknown>>)[0]?.id).toBe('item-1');
  });

  it('sanitizes 202 receipt locations by stripping userinfo, fragments, secret params, unsafe schemes, and bounding length safely (P2-03)', () => {
    expect(
      sanitizeExternalReceiptLocation(
        'https://user:pass@jobs.example.com/status/1?api_key=K1&token=T1&sig=S1&client_secret=CS1&my_secret=MS1&id=1&step=2#frag',
      ),
    ).toBe('https://jobs.example.com/status/1?id=1&step=2');

    expect(
      sanitizeExternalReceiptLocation('/status/42?auth_token=secret&job=ok#section', {
        baseUrl: 'https://user:pw@api.example.com/v1',
      }),
    ).toBe('https://api.example.com/status/42?job=ok');

    expect(sanitizeExternalReceiptLocation('javascript:alert(1)')).toBeUndefined();
    expect(sanitizeExternalReceiptLocation('data:text/html,<script>alert(1)</script>')).toBeUndefined();
    expect(sanitizeExternalReceiptLocation('/relative/without-base')).toBeUndefined();
    expect(sanitizeExternalReceiptLocation('https://jobs.example.com/a\r\nb')).toBeUndefined();

    // Long URL bounded to maxBytes remains a valid http(s) URL preserving origin
    const longUrl = `https://jobs.example.com/status/1?cursor=${'a'.repeat(700)}`;
    const bounded = sanitizeExternalReceiptLocation(longUrl, { maxBytes: 120 });
    expect(bounded).toBeDefined();
    expect(utf8ByteLength(bounded!)).toBeLessThanOrEqual(120);
    expect(new URL(bounded!).origin).toBe('https://jobs.example.com');

    // Origin itself exceeding maxBytes omits location instead of returning truncated scheme/host
    expect(
      sanitizeExternalReceiptLocation('https://jobs.example.com/status/1', { maxBytes: 12 }),
    ).toBeUndefined();
  });

  it('Task 4A: exposes Phase 4 OAuth2+PKCE auth types, issuer modes, token endpoint auth methods, and public metadata without breaking Phase 3 constant', () => {
    expect(EXTERNAL_OAUTH_ENABLED_IN_PHASE_3).toBe(false);
    expect(EXTERNAL_AUTH_TYPES).toEqual(['none', 'api_key', 'bearer', 'basic', 'oauth2_pkce']);
    expect(ISSUER_VERIFICATION_MODES).toEqual(['rfc9207_iss', 'dedicated_redirect_uri']);
    expect(TOKEN_ENDPOINT_AUTH_METHODS).toEqual([
      'client_secret_post',
      'client_secret_basic',
      'none',
    ]);
    expect(ISSUER_KEY_REGEX.test('0123456789abcdef')).toBe(true);
    expect(ISSUER_KEY_REGEX.test('0123456789ABCDEF')).toBe(false);
    expect(ISSUER_KEY_REGEX.test('0123456789abcde')).toBe(false);
    expect(ISSUER_KEY_REGEX.test('0123456789abcdef0')).toBe(false);

    const authType: ExternalAuthType = 'oauth2_pkce';
    const issuerMode: IssuerVerificationMode = 'rfc9207_iss';
    const authMethod: TokenEndpointAuthMethod = 'client_secret_basic';

    expect(isExternalAuthType(authType)).toBe(true);
    expect(isExternalAuthType('bearer')).toBe(true);
    expect(isExternalAuthType('oauth2')).toBe(false);
    expect(isExternalAuthType(null)).toBe(false);

    expect(isIssuerVerificationMode(issuerMode)).toBe(true);
    expect(isIssuerVerificationMode('dedicated_redirect_uri')).toBe(true);
    expect(isIssuerVerificationMode('other')).toBe(false);

    expect(isTokenEndpointAuthMethod(authMethod)).toBe(true);
    expect(isTokenEndpointAuthMethod('client_secret_post')).toBe(true);
    expect(isTokenEndpointAuthMethod('none')).toBe(true);
    expect(isTokenEndpointAuthMethod('private_key_jwt')).toBe(false);

    const oauthConfig: ExternalOAuth2AuthConfig = {
      authorizationUrl: 'https://idp.example.com/authorize',
      tokenUrl: 'https://idp.example.com/token',
      revokeUrl: 'https://idp.example.com/revoke',
      clientId: 'client-123',
      scopes: ['read', 'write'],
      issuerVerificationMode: 'dedicated_redirect_uri',
      expectedIssuer: 'https://idp.example.com',
      tokenEndpointAuthMethod: 'client_secret_post',
      rotatingRefreshTokens: true,
    };
    const publicMeta: ExternalOAuthPublicMeta = {
      issuerKey: '0123456789abcdef',
      issuerVerificationMode: 'dedicated_redirect_uri',
      callbackPath: '/connections/external/11111111-1111-4111-8111-111111111111/0123456789abcdef/callback',
      redirectUri:
        'https://app.example.com/connections/external/11111111-1111-4111-8111-111111111111/0123456789abcdef/callback',
      authorizeHost: 'idp.example.com',
      tokenHost: 'idp.example.com',
      resourceHost: 'api.example.com',
      expectedIssuer: 'https://idp.example.com',
      tokenEndpointAuthMethod: 'client_secret_post',
      rotatingRefreshTokens: true,
      requiresClientSecret: true,
      hasClientSecret: false,
    };

    expect(oauthConfig.tokenEndpointAuthMethod).toBe('client_secret_post');
    expect(publicMeta.requiresClientSecret).toBe(true);
  });
});
