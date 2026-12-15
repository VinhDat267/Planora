import { describe, expect, it } from 'vitest';
import type { PlanStep, ToolDefinition } from '@wap/tool-schemas';
import { StepRunner, resolveArgs, resolveRef, resolveValue } from '../src/index.js';

describe('0A resolved-args (@wap/executor)', () => {
  it('0A Một bộ kiểm tra schema cho hai thời điểm', async () => {
    let adapterCalls = 0;
    const errors: string[] = [];

    const runner = new StepRunner({
      getAdapter: () => ({
        execute: async () => {
          adapterCalls++;
          return { ok: true };
        },
      }),
    });

    const outputs = new Map<string, any>([
      [
        's1',
        {
          empty: '',
          tooLong: 'x'.repeat(513),
          badListId: '../outside',
          validListId: 'list_1',
          validTitle: 'Valid title',
        },
      ],
    ]);

    const cases: Array<{ tag: string; expectedMsg: RegExp; step: PlanStep }> = [
      {
        tag: 'minLength',
        expectedMsg: /minLength/i,
        step: {
          id: 'step_min',
          tool: 'trello.create_card',
          description: 'minLength',
          args: { listId: { $ref: 's1.output.validListId' }, title: { $ref: 's1.output.empty' } },
          dependsOn: ['s1'],
        },
      },
      {
        tag: 'maxLength',
        expectedMsg: /maxLength/i,
        step: {
          id: 'step_max',
          tool: 'trello.create_card',
          description: 'maxLength',
          args: { listId: { $ref: 's1.output.validListId' }, title: { $ref: 's1.output.tooLong' } },
          dependsOn: ['s1'],
        },
      },
      {
        tag: 'pattern',
        expectedMsg: /pattern/i,
        step: {
          id: 'step_pat',
          tool: 'trello.create_card',
          description: 'pattern',
          args: { listId: { $ref: 's1.output.badListId' }, title: { $ref: 's1.output.validTitle' } },
          dependsOn: ['s1'],
        },
      },
      {
        tag: 'invalidRef',
        expectedMsg: /not found/i,
        step: {
          id: 'step_ref',
          tool: 'trello.create_card',
          description: 'invalidRef',
          args: { listId: { $ref: 's1.output.validListId' }, title: { $ref: 's1.output.missingField' } },
          dependsOn: ['s1'],
        },
      },
      {
        tag: 'unsafeKey',
        expectedMsg: /unsafe key '__proto__'/i,
        step: {
          id: 'step_unsafe',
          tool: 'trello.create_card',
          description: 'unsafeKey',
          args: { listId: { $ref: 's1.output.validListId' }, title: { $ref: 's1.output.__proto__.polluted' } },
          dependsOn: ['s1'],
        },
      },
    ];

    for (const c of cases) {
      const res = await runner.executeStep(c.step, outputs);
      expect(res.status).toBe('failed');
      expect(res.error?.category).toBe('VALIDATION');
      expect(res.error?.details?.requestSent).toBe(false);
      expect(res.error?.message).toMatch(c.expectedMsg);
      errors.push(c.tag);
    }

    expect(errors).toEqual(['minLength', 'maxLength', 'pattern', 'invalidRef', 'unsafeKey']);
    expect(adapterCalls).toBe(0);
  });

  it('blocks __proto__, prototype, constructor and inherited properties in resolveRef, resolveTemplate and resolveValue', () => {
    const inheritedProto = { secretFromProto: 'leak' };
    const objWithProto = Object.create(inheritedProto);
    objWithProto.ownProp = 'ok';

    const outputs = new Map<string, any>([
      ['s1', { id: 'card_1', nested: objWithProto }],
    ]);

    expect(resolveRef('s1.output.nested.ownProp', outputs)).toBe('ok');

    for (const badRef of [
      's1.output.__proto__',
      's1.output.constructor',
      's1.output.prototype',
      's1.output.toString',
      's1.output.hasOwnProperty',
      's1.output.nested.secretFromProto',
      "s1.output['__proto__']",
      's1.output..id',
      '__proto__.output.id',
    ]) {
      let caught: any;
      try {
        resolveRef(badRef, outputs);
      } catch (err) {
        caught = err;
      }
      expect(caught, badRef).toBeDefined();
      expect(caught.category).toBe('VALIDATION');
      expect(caught.details).toEqual({ requestSent: false });
    }

    expect(() =>
      resolveArgs({ text: { $template: 'Leak: ${s1.output.constructor}' } }, outputs),
    ).toThrow();

    expect(() => resolveValue(JSON.parse('{"__proto__":{"polluted":true}}'), outputs)).toThrow();
    expect(() => resolveValue({ constructor: 'evil' }, outputs)).toThrow();
    expect(() => resolveValue({ prototype: 'evil' }, outputs)).toThrow();
    expect(() => resolveValue(Object.create({ inherited: 'bad' }), outputs)).toThrow();
  });

  it('validates resolvedArgs AFTER resolveArgs and coerceStringParams including nullable unions and Notion maxProperties', async () => {
    let adapterCalls = 0;
    const runner = new StepRunner({
      getAdapter: () => ({
        execute: async (_tool, args) => {
          adapterCalls++;
          return args;
        },
      }),
    });

    const outputs = new Map<string, any>([
      [
        's1',
        {
          longMessages: Array.from({ length: 200 }, (_, i) => ({ text: `Long message #${i} `.repeat(3) })),
          badDate: 'not-a-date',
          nullDate: null,
          props101: Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'v'])),
        },
      ],
    ]);

    // 1. Coerced string exceeds notion.create_page content maxLength (4000) -> blocked before dispatch
    const tooLongCoerced = await runner.executeStep(
      {
        id: 'notion_long',
        tool: 'notion.create_page',
        description: 'Create page',
        args: {
          databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          title: 'Summary',
          content: { $ref: 's1.output.longMessages' },
        },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(tooLongCoerced.status).toBe('failed');
    expect(tooLongCoerced.error?.category).toBe('VALIDATION');
    expect(tooLongCoerced.error?.details?.requestSent).toBe(false);

    // 2. Notion properties > maxProperties (100) after $ref -> blocked before dispatch
    const tooManyProps = await runner.executeStep(
      {
        id: 'notion_props',
        tool: 'notion.create_page',
        description: 'Create page',
        args: {
          databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          title: 'Summary',
          properties: { $ref: 's1.output.props101' },
        },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(tooManyProps.status).toBe('failed');
    expect(tooManyProps.error?.category).toBe('VALIDATION');
    expect(tooManyProps.error?.details?.requestSent).toBe(false);

    // 3. Nullable union (myjira.update_issue dueDate: ['string', 'null']) rejects bad resolved string
    const badNullable = await runner.executeStep(
      {
        id: 'jira_bad_date',
        tool: 'myjira.update_issue',
        description: 'Update issue',
        args: {
          siteId: 'site_1',
          issueKey: 'ATI-1',
          dueDate: { $ref: 's1.output.badDate' },
        },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(badNullable.status).toBe('failed');
    expect(badNullable.error?.category).toBe('VALIDATION');
    expect(badNullable.error?.details?.requestSent).toBe(false);
    expect(adapterCalls).toBe(0);

    // 4. Nullable union accepts null after $ref resolution
    const okNullable = await runner.executeStep(
      {
        id: 'jira_null_date',
        tool: 'myjira.update_issue',
        description: 'Clear dueDate',
        args: {
          siteId: 'site_1',
          issueKey: 'ATI-1',
          dueDate: { $ref: 's1.output.nullDate' },
        },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(okNullable.status).toBe('success');
    expect(okNullable.output.dueDate).toBeNull();
    expect(adapterCalls).toBe(1);
  });

  it('validates specialized myslack.chat_postMessage and myslack read branches before dispatch', async () => {
    let slackWriteCalls = 0;
    let adapterCalls = 0;

    const runner = new StepRunner({
      slackWrite: async (resolvedStep) => {
        slackWriteCalls++;
        return { ok: true, channel: resolvedStep.args.channel, ts: '1.1' };
      },
      getAdapter: () => ({
        execute: async () => {
          adapterCalls++;
          return { ok: true };
        },
      }),
    });

    const outputs = new Map<string, any>([['s1', { channelNum: 123 }]]);

    // Missing required field 'text' on myslack.chat_postMessage
    const missingText = await runner.executeStep(
      {
        id: 'slack_post_missing',
        tool: 'myslack.chat_postMessage',
        description: 'Post',
        args: { channel: 'C_ONE' },
        dependsOn: [],
      },
      outputs,
    );
    expect(missingText.status).toBe('failed');
    expect(missingText.error?.category).toBe('VALIDATION');
    expect(missingText.error?.details?.requestSent).toBe(false);

    // Wrong type for channel on myslack.chat_postMessage (literal 123, not coerced)
    const badChannel = await runner.executeStep(
      {
        id: 'slack_post_bad_type',
        tool: 'myslack.chat_postMessage',
        description: 'Post',
        args: { channel: 123 as any, text: 'Hello' },
        dependsOn: [],
      },
      outputs,
    );
    expect(badChannel.status).toBe('failed');
    expect(badChannel.error?.category).toBe('VALIDATION');
    expect(badChannel.error?.details?.requestSent).toBe(false);

    // Coerced object $ref for trello listId violates TRELLO_RESOURCE_ID_PATTERN
    const coercedPatternFail = await runner.executeStep(
      {
        id: 'coerced_pattern_fail',
        tool: 'trello.create_card',
        description: 'Coerced pattern fail',
        args: { listId: { $ref: 's1.output' }, title: 'Valid' },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(coercedPatternFail.status).toBe('failed');
    expect(coercedPatternFail.error?.category).toBe('VALIDATION');
    expect(coercedPatternFail.error?.details?.requestSent).toBe(false);

    // Unexpected extra field on myslack.chat_postMessage
    const extraField = await runner.executeStep(
      {
        id: 'slack_post_extra',
        tool: 'myslack.chat_postMessage',
        description: 'Post',
        args: { channel: 'C_ONE', text: 'Hello', extra: 'bad' },
        dependsOn: [],
      },
      outputs,
    );
    expect(extraField.status).toBe('failed');
    expect(extraField.error?.category).toBe('VALIDATION');
    expect(extraField.error?.details?.requestSent).toBe(false);

    // myslack read path with unsafe $ref
    const badRead = await runner.executeStep(
      {
        id: 'slack_read_bad',
        tool: 'myslack.users_info',
        description: 'Read',
        args: { user: { $ref: 's1.output.__proto__' } },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(badRead.status).toBe('failed');
    expect(badRead.error?.details?.requestSent).toBe(false);

    expect(slackWriteCalls).toBe(0);
    expect(adapterCalls).toBe(0);

    // Valid myslack.chat_postMessage succeeds
    const validPost = await runner.executeStep(
      {
        id: 'slack_post_ok',
        tool: 'myslack.chat_postMessage',
        description: 'Post',
        args: { channel: 'C_ONE', text: 'Hello' },
        dependsOn: [],
      },
      outputs,
    );
    expect(validPost.status).toBe('success');
    expect(slackWriteCalls).toBe(1);
  });

  it('allows server-attached approvedSource only on gmail.forward, update_draft, and send_draft', async () => {
    let adapterCalls = 0;
    const runner = new StepRunner({
      getAdapter: () => ({
        execute: async () => {
          adapterCalls++;
          return { id: 'm1', threadId: 't1' };
        },
      }),
    });

    const approvedSource = {
      messageId: 'm0',
      subject: 'Subj',
      body: 'Body',
      bodyTruncated: false,
      attachments: [],
    };

    const forwardOk = await runner.executeStep(
      {
        id: 'fwd',
        tool: 'gmail.forward',
        description: 'Forward',
        args: { threadId: 't1', to: ['lan@example.com'], approvedSource },
        dependsOn: [],
      },
      new Map(),
    );
    expect(forwardOk.status).toBe('success');
    expect(adapterCalls).toBe(1);

    const sendWithSourceRejected = await runner.executeStep(
      {
        id: 'send_bad',
        tool: 'gmail.send_message',
        description: 'Send',
        args: { to: ['lan@example.com'], subject: 'S', body: 'B', approvedSource },
        dependsOn: [],
      },
      new Map(),
    );
    expect(sendWithSourceRejected.status).toBe('failed');
    expect(sendWithSourceRejected.error?.category).toBe('VALIDATION');
    expect(sendWithSourceRejected.error?.details?.requestSent).toBe(false);
    expect(adapterCalls).toBe(1);
  });

  it('resolves $ref and $template with Vietnamese and spaced column keys in sheets.read_range -> trello.create_card while preserving prototype protection', async () => {
    const dispatched: Array<{ tool: string; args: Record<string, any> }> = [];
    const runner = new StepRunner({
      getAdapter: () => ({
        execute: async (tool, args) => {
          dispatched.push({ tool, args });
          return { id: 'card_1', name: args.title };
        },
      }),
    });

    const outputs = new Map<string, any>([
      [
        'read',
        {
          range: 'Khách hàng!A1:D2',
          values: [
            ['name', 'Full Name', 'Họ tên', 'Tên'],
            ['alice', 'Nguyễn Minh', 'Trần Lan', 'Lan'],
          ],
          records: [
            {
              name: 'alice',
              'Full Name': 'Nguyễn Minh',
              'Họ tên': 'Trần Lan',
              'Tên': 'Lan',
            },
          ],
        },
      ],
    ]);

    for (const [key, expected] of [
      ['name', 'alice'],
      ['Full Name', 'Nguyễn Minh'],
      ['Họ tên', 'Trần Lan'],
      ['Tên', 'Lan'],
    ] as const) {
      const res = await runner.executeStep(
        {
          id: `card_${key}`,
          tool: 'trello.create_card',
          description: `Create card for ${key}`,
          args: {
            listId: 'list_1',
            title: { $ref: `read.output.records[0].${key}` },
            desc: { $template: `Cột ${key}: \${read.output.records[0].${key}}` },
          },
          dependsOn: ['read'],
        },
        outputs,
      );
      expect(res.status, key).toBe('success');
      expect(dispatched[dispatched.length - 1]?.args).toEqual({
        listId: 'list_1',
        title: expected,
        desc: `Cột ${key}: ${expected}`,
      });
    }

    // Prototype keys, inherited keys, and bracket injection must stay blocked pre-dispatch
    const callsBeforeUnsafe = dispatched.length;
    for (const badRef of [
      'read.output.records[0].__proto__',
      'read.output.records[0]. __proto__ ',
      'read.output.records[0].constructor',
      'read.output.records[0].prototype',
      'read.output.records[0].toString',
      "read.output.records[0]['Họ tên']",
      'read.output.records[abc].Họ tên',
    ]) {
      const blocked = await runner.executeStep(
        {
          id: 'card_bad',
          tool: 'trello.create_card',
          description: 'Unsafe ref',
          args: { listId: 'list_1', title: { $ref: badRef } },
          dependsOn: ['read'],
        },
        outputs,
      );
      expect(blocked.status, badRef).toBe('failed');
      expect(blocked.error?.category, badRef).toBe('VALIDATION');
      expect(blocked.error?.details?.requestSent, badRef).toBe(false);
    }
    expect(dispatched.length).toBe(callsBeforeUnsafe);
  });

  it('allows $ref resolving to null for required nullable property on ext.fixture.update', async () => {
    const extFixtureUpdate: ToolDefinition = {
      name: 'ext.fixture.update',
      service: 'ext',
      description: 'Update fixture with nullable required dueDate',
      sideEffect: 'write',
      riskLevel: 'medium',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dueDate'],
        properties: {
          dueDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
        },
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
      },
    };
    const runtimeCatalog = new Map<string, ToolDefinition>([[extFixtureUpdate.name, extFixtureUpdate]]);
    const dispatched: Array<Record<string, any>> = [];
    const runner = new StepRunner({
      catalog: runtimeCatalog,
      stepPolicies: {
        u_null: { toolName: 'ext.fixture.update', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
        u_bad_pattern: { toolName: 'ext.fixture.update', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
        u_bad_type: { toolName: 'ext.fixture.update', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
        u_missing: { toolName: 'ext.fixture.update', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
      },
      getBoundAdapter: () => ({
        execute: async (_tool, args) => {
          dispatched.push(args);
          return { ok: true };
        },
      }),
    });

    const outputs = new Map<string, any>([['s1', { dueDate: null, badDueDate: 'not-a-date' }]]);

    const okNull = await runner.executeStep(
      {
        id: 'u_null',
        tool: 'ext.fixture.update',
        description: 'Clear dueDate',
        args: { dueDate: { $ref: 's1.output.dueDate' } },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(okNull.status).toBe('success');
    expect(dispatched).toEqual([{ dueDate: null }]);

    const badRefPattern = await runner.executeStep(
      {
        id: 'u_bad_pattern',
        tool: 'ext.fixture.update',
        description: 'Invalid date string from ref',
        args: { dueDate: { $ref: 's1.output.badDueDate' } },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(badRefPattern.status).toBe('failed');
    expect(badRefPattern.error?.category).toBe('VALIDATION');
    expect(badRefPattern.error?.details?.requestSent).toBe(false);
    expect(dispatched).toHaveLength(1);

    const badLiteralType = await runner.executeStep(
      {
        id: 'u_bad_type',
        tool: 'ext.fixture.update',
        description: 'Wrong literal type',
        args: { dueDate: 42 },
        dependsOn: [],
      },
      outputs,
    );
    expect(badLiteralType.status).toBe('failed');
    expect(badLiteralType.error?.category).toBe('VALIDATION');
    expect(badLiteralType.error?.details?.requestSent).toBe(false);
    expect(dispatched).toHaveLength(1);

    const missingField = await runner.executeStep(
      {
        id: 'u_missing',
        tool: 'ext.fixture.update',
        description: 'Missing dueDate',
        args: {},
        dependsOn: [],
      },
      outputs,
    );
    expect(missingField.status).toBe('failed');
    expect(missingField.error?.category).toBe('VALIDATION');
    expect(missingField.error?.details?.requestSent).toBe(false);
    expect(dispatched).toHaveLength(1);
  });

  it('enforces anyOf required and not required combinations when a nullable $ref resolves to null', async () => {
    const extPatch: ToolDefinition = {
      name: 'ext.fixture.patch',
      service: 'ext',
      description: 'Patch either dueDate (nullable) or title, but never both',
      sideEffect: 'write',
      riskLevel: 'medium',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          dueDate: { type: ['string', 'null'] },
          title: { type: 'string', minLength: 1 },
        },
        anyOf: [{ required: ['dueDate'] }, { required: ['title'] }],
        not: { required: ['dueDate', 'title'] },
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' } },
      },
    };
    const dispatched: Array<Record<string, any>> = [];
    const runner = new StepRunner({
      catalog: new Map([[extPatch.name, extPatch]]),
      stepPolicies: {
        p_ok: { toolName: 'ext.fixture.patch', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
        p_forbidden: { toolName: 'ext.fixture.patch', sideEffect: 'write', requiresApproval: true, pluginId: 'external', bindingKey: 'ext:11111111-1111-4111-8111-111111111111' },
      },
      getBoundAdapter: () => ({
        execute: async (_tool, args) => {
          dispatched.push(args);
          return { ok: true };
        },
      }),
    });

    const outputs = new Map<string, any>([['s1', { dueDate: null }]]);

    // { dueDate: null } satisfies anyOf: [{ required: ['dueDate'] }] and does not trigger not
    const onlyDueDate = await runner.executeStep(
      {
        id: 'p_ok',
        tool: 'ext.fixture.patch',
        description: 'Clear dueDate only',
        args: { dueDate: { $ref: 's1.output.dueDate' } },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(onlyDueDate.status).toBe('success');
    expect(dispatched).toEqual([{ dueDate: null }]);

    // { dueDate: null, title: 'edit' } must be blocked by not: { required: ['dueDate', 'title'] }
    const forbiddenCombo = await runner.executeStep(
      {
        id: 'p_forbidden',
        tool: 'ext.fixture.patch',
        description: 'Clear dueDate and edit title simultaneously',
        args: { dueDate: { $ref: 's1.output.dueDate' }, title: 'edit' },
        dependsOn: ['s1'],
      },
      outputs,
    );
    expect(forbiddenCombo.status).toBe('failed');
    expect(forbiddenCombo.error?.category).toBe('VALIDATION');
    expect(forbiddenCombo.error?.details?.requestSent).toBe(false);
    expect(dispatched).toHaveLength(1);
  });
});
