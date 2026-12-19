import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { startFakePluginOAuthServer } from './fake-plugin-oauth.mjs';
import { startFakeOpenApiServer } from './fake-openapi-server.mjs';
import { startFakeMcpServer } from './fake-mcp-server.mjs';

function makePkce() {
  const codeVerifier = randomBytes(32).toString('base64url');
  const codeChallenge = createHash('sha256').update(codeVerifier, 'ascii').digest('base64url');
  return { codeVerifier, codeChallenge };
}

function encodeRfc6749FormComponent(value) {
  return encodeURIComponent(value)
    .replace(/%20/g, '+')
    .replace(/[!'()~]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

async function authorize(server, { clientId, redirectUri, state, codeChallenge, scope = 'items:read items:write' }) {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    redirect_uri: redirectUri,
    state,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
    scope,
  });
  const res = await fetch(`${server.authorizeUrl}?${params.toString()}`, { redirect: 'manual' });
  return res;
}

test('authorization_code PKCE S256 happy path for client_secret_post, client_secret_basic (RFC 6749 encoded), and none', async (t) => {
  const redirectUri = 'http://127.0.0.1:5174/connections/callback';
  const basicSecret = "sec ret+a!b'c(d)e~f:g%20h";
  const server = await startFakePluginOAuthServer({
    allowedClients: [
      {
        clientId: 'post-client',
        clientSecret: 'post-secret-123',
        tokenEndpointAuthMethod: 'client_secret_post',
      },
      {
        clientId: 'basic client:1',
        clientSecret: basicSecret,
        tokenEndpointAuthMethod: 'client_secret_basic',
      },
      {
        clientId: 'public-client',
        tokenEndpointAuthMethod: 'none',
      },
    ],
  });
  t.after(() => server.close());

  // 1. client_secret_post
  {
    const pkce = makePkce();
    const authRes = await authorize(server, {
      clientId: 'post-client',
      redirectUri,
      state: 'state-post',
      codeChallenge: pkce.codeChallenge,
    });
    assert.equal(authRes.status, 302);
    const loc = new URL(authRes.headers.get('location'));
    assert.equal(loc.searchParams.get('state'), 'state-post');
    assert.equal(loc.searchParams.get('iss'), server.issuer);
    const code = loc.searchParams.get('code');
    assert.ok(code);
    assert.equal(server.stats.lastAuthorizeRedirectUrl, loc.toString());

    const tokenRes = await fetch(server.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: 'post-client',
        client_secret: 'post-secret-123',
      }),
    });
    assert.equal(tokenRes.status, 200);
    assert.equal(tokenRes.headers.get('cache-control'), 'no-store');
    const body = await tokenRes.json();
    assert.equal(body.token_type, 'Bearer');
    assert.ok(body.access_token);
    assert.ok(body.refresh_token);
    assert.equal(body.expires_in, 3600);
    assert.equal(server.validateBearerToken(body.access_token), true);
  }

  // 2. client_secret_basic with RFC 6749 percent-encoding
  {
    const pkce = makePkce();
    const authRes = await authorize(server, {
      clientId: 'basic client:1',
      redirectUri,
      state: 'state-basic',
      codeChallenge: pkce.codeChallenge,
    });
    assert.equal(authRes.status, 302);
    const loc = new URL(authRes.headers.get('location'));
    const code = loc.searchParams.get('code');
    assert.ok(code);

    const basicHeader = Buffer.from(
      `${encodeRfc6749FormComponent('basic client:1')}:${encodeRfc6749FormComponent(basicSecret)}`,
      'utf8',
    ).toString('base64');

    const tokenRes = await fetch(server.tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Authorization: `Basic ${basicHeader}`,
      },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
      }),
    });
    assert.equal(tokenRes.status, 200);
    const body = await tokenRes.json();
    assert.equal(server.validateBearerToken(body.access_token), true);
  }

  // 3. none (public PKCE client) — accepts without secret, rejects unexpected client_secret
  {
    const pkce = makePkce();
    const authRes = await authorize(server, {
      clientId: 'public-client',
      redirectUri,
      state: 'state-public',
      codeChallenge: pkce.codeChallenge,
    });
    assert.equal(authRes.status, 302);
    const code = new URL(authRes.headers.get('location')).searchParams.get('code');
    assert.ok(code);

    const badSecretRes = await fetch(server.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: 'public-client',
        client_secret: 'unexpected-secret',
      }),
    });
    assert.equal(badSecretRes.status, 401);
    const badBody = await badSecretRes.json();
    assert.equal(badBody.error, 'invalid_client');

    const tokenRes = await fetch(server.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: 'public-client',
      }),
    });
    assert.equal(tokenRes.status, 200);
    const body = await tokenRes.json();
    assert.equal(server.validateBearerToken(body.access_token), true);
  }

  assert.equal(server.stats.authorizeHits, 3);
  assert.equal(server.stats.authCodeTokenHits, 3);
  assert.equal(server.stats.issuedAccessTokens.length, 3);
  assert.equal(server.stats.issuedRefreshTokens.length, 3);
});

test('wrong code_verifier and authorization code replay both return 400 invalid_grant', async (t) => {
  const redirectUri = 'http://127.0.0.1:5174/connections/callback';
  const server = await startFakePluginOAuthServer({
    clientId: 'pkce-client',
    clientSecret: 'pkce-secret',
    tokenEndpointAuthMethod: 'client_secret_post',
  });
  t.after(() => server.close());

  // Wrong code_verifier
  const pkce1 = makePkce();
  const res1 = await authorize(server, {
    clientId: 'pkce-client',
    redirectUri,
    state: 's1',
    codeChallenge: pkce1.codeChallenge,
  });
  const code1 = new URL(res1.headers.get('location')).searchParams.get('code');
  const badVerifierRes = await fetch(server.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code1,
      redirect_uri: redirectUri,
      code_verifier: 'wrong_verifier_'.padEnd(48, 'x'),
      client_id: 'pkce-client',
      client_secret: 'pkce-secret',
    }),
  });
  assert.equal(badVerifierRes.status, 400);
  assert.equal((await badVerifierRes.json()).error, 'invalid_grant');

  // Replay of already-consumed authorization code (even with valid verifier!)
  const pkce2 = makePkce();
  const res2 = await authorize(server, {
    clientId: 'pkce-client',
    redirectUri,
    state: 's2',
    codeChallenge: pkce2.codeChallenge,
  });
  const code2 = new URL(res2.headers.get('location')).searchParams.get('code');
  const firstUse = await fetch(server.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code2,
      redirect_uri: redirectUri,
      code_verifier: pkce2.codeVerifier,
      client_id: 'pkce-client',
      client_secret: 'pkce-secret',
    }),
  });
  assert.equal(firstUse.status, 200);

  const replayUse = await fetch(server.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code2,
      redirect_uri: redirectUri,
      code_verifier: pkce2.codeVerifier,
      client_id: 'pkce-client',
      client_secret: 'pkce-secret',
    }),
  });
  assert.equal(replayUse.status, 400);
  assert.equal((await replayUse.json()).error, 'invalid_grant');
  assert.equal(server.stats.invalidGrantHits, 2);
});

test('rotating refresh_token rotates cleanly, rejects reuse, and validateBearerToken reflects expiry & refresh', async (t) => {
  const redirectUri = 'http://127.0.0.1:5174/connections/callback';
  const server = await startFakePluginOAuthServer({
    clientId: 'rot-client',
    clientSecret: 'rot-secret',
    rotatingRefreshTokens: true,
  });
  t.after(() => server.close());

  const pkce = makePkce();
  const authRes = await authorize(server, {
    clientId: 'rot-client',
    redirectUri,
    state: 's-rot',
    codeChallenge: pkce.codeChallenge,
  });
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');

  const initial = await (
    await fetch(server.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: 'rot-client',
        client_secret: 'rot-secret',
      }),
    })
  ).json();

  assert.equal(server.validateBearerToken(initial.access_token), true);
  assert.equal(server.validateBearerToken('unknown-token'), false);

  server.expireAllAccessTokens();
  assert.equal(server.validateBearerToken(initial.access_token), false);

  const refreshRes = await fetch(server.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'rot-client',
      client_secret: 'rot-secret',
    }),
  });
  assert.equal(refreshRes.status, 200);
  const rotated = await refreshRes.json();
  assert.notEqual(rotated.access_token, initial.access_token);
  assert.notEqual(rotated.refresh_token, initial.refresh_token);
  assert.equal(server.validateBearerToken(initial.access_token), false);
  assert.equal(server.validateBearerToken(rotated.access_token), true);
  assert.equal(server.stats.refreshTokenHits, 1);

  // Reusing rotated-out refresh_token must return 400 invalid_grant
  const reuseRes = await fetch(server.tokenUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: initial.refresh_token,
      client_id: 'rot-client',
      client_secret: 'rot-secret',
    }),
  });
  assert.equal(reuseRes.status, 400);
  assert.equal((await reuseRes.json()).error, 'invalid_grant');
  assert.equal(server.stats.refreshTokenHits, 2);
  assert.equal(server.stats.invalidGrantHits, 1);
});

test('supports all 4 issuerMode values: valid, omit, wrong, and duplicate', async (t) => {
  const redirectUri = 'http://127.0.0.1:5174/connections/callback';
  const server = await startFakePluginOAuthServer({
    clientId: 'iss-client',
    clientSecret: 'iss-secret',
  });
  t.after(() => server.close());

  const pkce = makePkce();

  // valid
  server.setIssuerMode('valid');
  const validLoc = new URL(
    (
      await authorize(server, {
        clientId: 'iss-client',
        redirectUri,
        state: 'st-valid',
        codeChallenge: pkce.codeChallenge,
      })
    ).headers.get('location'),
  );
  assert.deepEqual(validLoc.searchParams.getAll('iss'), [server.issuer]);

  // omit
  server.setIssuerMode('omit');
  const omitLoc = new URL(
    (
      await authorize(server, {
        clientId: 'iss-client',
        redirectUri,
        state: 'st-omit',
        codeChallenge: pkce.codeChallenge,
      })
    ).headers.get('location'),
  );
  assert.deepEqual(omitLoc.searchParams.getAll('iss'), []);

  // wrong
  server.setIssuerMode('wrong', 'http://127.0.0.1:9999/evil-issuer');
  const wrongLoc = new URL(
    (
      await authorize(server, {
        clientId: 'iss-client',
        redirectUri,
        state: 'st-wrong',
        codeChallenge: pkce.codeChallenge,
      })
    ).headers.get('location'),
  );
  assert.deepEqual(wrongLoc.searchParams.getAll('iss'), ['http://127.0.0.1:9999/evil-issuer']);

  // duplicate
  server.setIssuerMode('duplicate', 'http://127.0.0.1:9999/dup-issuer');
  const dupLoc = new URL(
    (
      await authorize(server, {
        clientId: 'iss-client',
        redirectUri,
        state: 'st-dup',
        codeChallenge: pkce.codeChallenge,
      })
    ).headers.get('location'),
  );
  assert.deepEqual(dupLoc.searchParams.getAll('iss'), [
    server.issuer,
    'http://127.0.0.1:9999/dup-issuer',
  ]);
});

test('integrates validateBearerToken dynamically with fake-openapi-server and fake-mcp-server', async (t) => {
  const redirectUri = 'http://127.0.0.1:5174/connections/callback';
  const oauth = await startFakePluginOAuthServer({
    clientId: 'res-client',
    clientSecret: 'res-secret',
    rotatingRefreshTokens: true,
  });
  t.after(() => oauth.close());

  const oa = await startFakeOpenApiServer({
    validateBearerToken: (token) => oauth.validateBearerToken(token),
  });
  t.after(() => oa.close());

  const mcp = await startFakeMcpServer({
    expectedAuth: {
      type: 'bearer',
      validateToken: (token) => oauth.validateBearerToken(token),
    },
  });
  t.after(() => mcp.close());

  const pkce = makePkce();
  const authRes = await authorize(oauth, {
    clientId: 'res-client',
    redirectUri,
    state: 'st-res',
    codeChallenge: pkce.codeChallenge,
  });
  const code = new URL(authRes.headers.get('location')).searchParams.get('code');
  const firstTokens = await (
    await fetch(oauth.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pkce.codeVerifier,
        client_id: 'res-client',
        client_secret: 'res-secret',
      }),
    })
  ).json();

  // Unauthenticated -> 401
  assert.equal((await fetch(`${oa.origin}/items`)).status, 401);
  // Authenticated OpenAPI -> 200 and recorded
  const oaOk = await fetch(`${oa.origin}/items`, {
    headers: { Authorization: `Bearer ${firstTokens.access_token}` },
  });
  assert.equal(oaOk.status, 200);
  assert.equal(oa.stats.lastAuthorizationHeader, `Bearer ${firstTokens.access_token}`);
  assert.deepEqual(oa.stats.acceptedBearerTokens, [firstTokens.access_token]);

  // Authenticated MCP initialize -> 200
  const mcpOk = await fetch(`${mcp.origin}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${firstTokens.access_token}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
  });
  assert.equal(mcpOk.status, 200);

  // Expire tokens -> both OpenAPI and MCP reject with 401
  oauth.expireAllAccessTokens();
  assert.equal(
    (await fetch(`${oa.origin}/items`, {
      headers: { Authorization: `Bearer ${firstTokens.access_token}` },
    })).status,
    401,
  );
  assert.equal(
    (await fetch(`${mcp.origin}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${firstTokens.access_token}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize', params: {} }),
    })).status,
    401,
  );

  // Refresh -> new token accepted by OpenAPI & MCP
  const refreshed = await (
    await fetch(oauth.tokenUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: firstTokens.refresh_token,
        client_id: 'res-client',
        client_secret: 'res-secret',
      }),
    })
  ).json();

  const oaRefreshed = await fetch(`${oa.origin}/items`, {
    headers: { Authorization: `Bearer ${refreshed.access_token}` },
  });
  assert.equal(oaRefreshed.status, 200);
  assert.equal(oa.stats.acceptedBearerTokens.at(-1), refreshed.access_token);
});
