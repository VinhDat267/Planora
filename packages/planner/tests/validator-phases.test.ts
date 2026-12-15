import { describe, expect, it } from 'vitest';
import {
  GMAIL_TOOLS,
  MYJIRA_TOOLS,
  NOTION_TOOLS,
  SLACK_TOOLS,
  TRELLO_TOOLS,
} from '@wap/tool-schemas';
import { normalizedRecipient, validatePlan, validateSchemaValue } from '../src/index.js';

describe('0A validator-phases (@wap/planner)', () => {
  const catalog = [...TRELLO_TOOLS, ...SLACK_TOOLS, ...GMAIL_TOOLS, ...NOTION_TOOLS, ...MYJIRA_TOOLS];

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
});
