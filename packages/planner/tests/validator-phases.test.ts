import { describe, expect, it } from 'vitest';
import {
  GMAIL_TOOLS,
  MYJIRA_TOOLS,
  NOTION_TOOLS,
  SHEETS_TOOLS,
  SLACK_TOOLS,
  TRELLO_TOOLS,
  type ToolDefinition,
} from '@wap/tool-schemas';
import { normalizedRecipient, validatePlan, validateSchemaValue } from '../src/index.js';

describe('0A validator-phases (@wap/planner)', () => {
  const catalog = [...TRELLO_TOOLS, ...SLACK_TOOLS, ...GMAIL_TOOLS, ...NOTION_TOOLS, ...MYJIRA_TOOLS, ...SHEETS_TOOLS];

  const makePlan = (steps: any[]) =>
    JSON.stringify({
      kind: 'plan',
      thinking: 'Verify schema validation phases',
      summary: 'Run step',
      warnings: [],
      steps,
    });

  it('0A Một bộ kiểm tra schema cho hai thời điểm', () => {
    let adapterCalls = 0;
    const errors: string[] = [];

    const minRes = validatePlan(
      makePlan([
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: '' },
          dependsOn: [],
        },
      ]),
      catalog,
    );
    if (!minRes.valid && minRes.layer === 'schema' && minRes.error.includes('minLength')) {
      errors.push('minLength');
    }

    const maxRes = validatePlan(
      makePlan([
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: 'x'.repeat(513) },
          dependsOn: [],
        },
      ]),
      catalog,
    );
    if (!maxRes.valid && maxRes.layer === 'schema' && maxRes.error.includes('maxLength')) {
      errors.push('maxLength');
    }

    const patRes = validatePlan(
      makePlan([
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: '../bad', title: 'Valid' },
          dependsOn: [],
        },
      ]),
      catalog,
    );
    if (!patRes.valid && patRes.layer === 'schema' && patRes.error.includes('pattern')) {
      errors.push('pattern');
    }

    const badRefRes = validatePlan(
      makePlan([
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: { $ref: 'missing_step.output.name' } },
          dependsOn: [],
        },
      ]),
      catalog,
    );
    if (!badRefRes.valid) {
      errors.push('invalidRef');
    }

    const unsafeRefRes = validatePlan(
      makePlan([
        {
          id: 's0',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: 'Base' },
          dependsOn: [],
        },
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: { $ref: 's0.output.__proto__.polluted' } },
          dependsOn: ['s0'],
        },
      ]),
      catalog,
    );
    if (!unsafeRefRes.valid && unsafeRefRes.error.includes('__proto__')) {
      errors.push('unsafeKey');
    }

    expect(errors).toEqual(['minLength', 'maxLength', 'pattern', 'invalidRef', 'unsafeKey']);
    expect(adapterCalls).toBe(0);
  });

  it('keeps legacy 3-arg planner wrapper defaulting to plan mode while supporting resolved mode', () => {
    const schema = { type: 'string', minLength: 2 };
    expect(validateSchemaValue({ $ref: 's1.output.name' }, schema, 'args.title')).toBeNull();
    expect((validateSchemaValue as any)({ $ref: 's1.output.name' }, schema, 'args.title', 'resolved')).not.toBeNull();
  });

  it('keeps x-recipient rules and shared normalizedRecipient at planner layer', () => {
    expect(normalizedRecipient(' Lan@Example.COM ')).toBe('lan@example.com');
    expect(normalizedRecipient('user@example.com\r\nBcc: evil@example.com')).toBeUndefined();
    expect(normalizedRecipient('${step_1.output.email}')).toBeUndefined();

    const gmailSend = GMAIL_TOOLS.find((t) => t.name === 'gmail.send_message')!;
    const badRes = validatePlan(
      makePlan([
        {
          id: 's1',
          tool: 'trello.create_card',
          description: 'Create card',
          args: { listId: 'list_1', title: 'Task' },
          dependsOn: [],
        },
        {
          id: 's2',
          tool: gmailSend.name,
          description: 'Send email',
          args: { to: [{ $ref: 's1.output.name' }], subject: 'Hi', body: 'Body' },
          dependsOn: ['s1'],
        },
      ]),
      catalog,
    );
    expect(badRes).toMatchObject({ valid: false, layer: 'schema' });
    if (!badRes.valid) expect(badRes.error).toContain('literal bare email addresses');
  });

  it('enforces maxProperties on notion.create_page and blocks inherited Object.prototype keys in args and $ref output checks', () => {
    const validId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const tooManyProps = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`p${i}`, 'val']));

    expect(
      validatePlan(
        makePlan([
          {
            id: 's1',
            tool: 'notion.create_page',
            description: 'Create page',
            args: { databaseId: validId, title: 'Notes', properties: tooManyProps },
            dependsOn: [],
          },
        ]),
        catalog,
      ),
    ).toMatchObject({ valid: false, layer: 'schema' });

    // Inherited property name 'toString' must not slip past additionalProperties: false
    expect(
      validatePlan(
        makePlan([
          {
            id: 's1',
            tool: 'trello.create_card',
            description: 'Create card',
            args: { listId: 'list_1', title: 'Task', toString: 'sneaky' },
            dependsOn: [],
          },
        ]),
        catalog,
      ),
    ).toMatchObject({ valid: false, layer: 'schema' });

    // Inherited property name 'toString' or 'constructor' in $ref output path must fail
    for (const seg of ['toString', 'constructor', '__proto__', 'prototype']) {
      expect(
        validatePlan(
          makePlan([
            {
              id: 's1',
              tool: 'trello.create_card',
              description: 'Create card',
              args: { listId: 'list_1', title: 'Task' },
              dependsOn: [],
            },
            {
              id: 's2',
              tool: 'slack.send_message',
              description: 'Notify',
              args: { channel: 'C1', text: { $ref: `s1.output.${seg}` } },
              dependsOn: ['s1'],
            },
          ]),
          catalog,
        ),
      ).toMatchObject({ valid: false });
    }
  });

  it('accepts sheets.read_range -> trello.create_card $ref and $template paths with Vietnamese and spaced column headers', () => {
    const spreadsheetId = 'spreadsheet_12345678901234';
    for (const columnRef of [
      'read.output.records[0].name',
      'read.output.records[0].Full Name',
      'read.output.records[0].Họ tên',
      'read.output.records[0].Tên',
    ]) {
      const refPlan = validatePlan(
        makePlan([
          {
            id: 'read',
            tool: 'sheets.read_range',
            description: 'Read sheet records',
            args: { spreadsheetId, range: 'Khách hàng!A1:D10' },
            dependsOn: [],
          },
          {
            id: 'card',
            tool: 'trello.create_card',
            description: 'Create card from sheet column',
            args: {
              listId: 'list_1',
              title: { $ref: columnRef },
              desc: { $template: `Khách hàng: \${${columnRef}}` },
            },
            dependsOn: ['read'],
          },
        ]),
        catalog,
      );
      expect(refPlan, columnRef).toMatchObject({ valid: true });
    }

    for (const unsafeRef of [
      'read.output.records[0].__proto__',
      'read.output.records[0]. __proto__ ',
      'read.output.records[0].constructor',
      'read.output.records[0].prototype',
    ]) {
      expect(
        validatePlan(
          makePlan([
            {
              id: 'read',
              tool: 'sheets.read_range',
              description: 'Read sheet records',
              args: { spreadsheetId, range: 'Khách hàng!A1:D10' },
              dependsOn: [],
            },
            {
              id: 'card',
              tool: 'trello.create_card',
              description: 'Create card with unsafe ref',
              args: { listId: 'list_1', title: { $ref: unsafeRef } },
              dependsOn: ['read'],
            },
          ]),
          catalog,
        ),
        unsafeRef,
      ).toMatchObject({ valid: false, layer: 'schema' });
    }
  });

  it('accepts literal null and $ref for required nullable properties on external fixture tools', () => {
    const extFixtureUpdate: ToolDefinition = {
      name: 'ext.fixture.update',
      service: 'ext',
      description: 'Update fixture record with nullable dueDate',
      sideEffect: 'write',
      riskLevel: 'medium',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['dueDate'],
        properties: {
          dueDate: { type: ['string', 'null'] },
        },
      },
      outputSchema: {
        type: 'object',
        properties: { ok: { type: 'boolean' }, dueDate: { type: ['string', 'null'] } },
      },
    };
    const extendedCatalog = [...catalog, extFixtureUpdate];

    expect(
      validatePlan(
        makePlan([
          {
            id: 'u1',
            tool: 'ext.fixture.update',
            description: 'Clear due date',
            args: { dueDate: null },
            dependsOn: [],
          },
        ]),
        extendedCatalog,
      ),
    ).toMatchObject({ valid: true });

    expect(
      validatePlan(
        makePlan([
          {
            id: 'u1',
            tool: 'ext.fixture.update',
            description: 'First update',
            args: { dueDate: null },
            dependsOn: [],
          },
          {
            id: 'u2',
            tool: 'ext.fixture.update',
            description: 'Propagate nullable dueDate via $ref',
            args: { dueDate: { $ref: 'u1.output.dueDate' } },
            dependsOn: ['u1'],
          },
        ]),
        extendedCatalog,
      ),
    ).toMatchObject({ valid: true });

    expect(
      validatePlan(
        makePlan([
          {
            id: 'u_missing',
            tool: 'ext.fixture.update',
            description: 'Missing required dueDate',
            args: {},
            dependsOn: [],
          },
        ]),
        extendedCatalog,
      ),
    ).toMatchObject({ valid: false, layer: 'schema' });

    const extPatch: ToolDefinition = {
      name: 'ext.fixture.patch',
      service: 'ext',
      description: 'Patch dueDate or title, never both',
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
    const patchCatalog = [...extendedCatalog, extPatch];

    expect(
      validatePlan(
        makePlan([
          {
            id: 'p_ok',
            tool: 'ext.fixture.patch',
            description: 'Clear dueDate only',
            args: { dueDate: null },
            dependsOn: [],
          },
        ]),
        patchCatalog,
      ),
    ).toMatchObject({ valid: true });

    expect(
      validatePlan(
        makePlan([
          {
            id: 'p_forbidden',
            tool: 'ext.fixture.patch',
            description: 'Clear dueDate and edit title simultaneously',
            args: { dueDate: null, title: 'edit' },
            dependsOn: [],
          },
        ]),
        patchCatalog,
      ),
    ).toMatchObject({ valid: false, layer: 'schema' });
  });
});
