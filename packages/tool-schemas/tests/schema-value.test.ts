import { describe, expect, it } from 'vitest';
import { NOTION_TOOLS, validateSchemaValue } from '../src/index.js';

describe('0A schema-value two-phase validator (@wap/tool-schemas)', () => {
  it('0A Một bộ kiểm tra schema cho hai thời điểm', () => {
    let adapterCalls = 0;
    const errors: string[] = [];

    const schema = {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'title'],
      properties: {
        id: { type: 'string', pattern: '^[a-z0-9_-]{3,20}$' },
        title: { type: 'string', minLength: 2, maxLength: 10 },
      },
    };

    const minErr = validateSchemaValue({ id: 'abc', title: 'x' }, schema, 'args', 'resolved');
    if (minErr?.includes('minLength')) errors.push('minLength');

    const maxErr = validateSchemaValue({ id: 'abc', title: '12345678901' }, schema, 'args', 'resolved');
    if (maxErr?.includes('maxLength')) errors.push('maxLength');

    const patErr = validateSchemaValue({ id: 'bad/id!', title: 'valid' }, schema, 'args', 'resolved');
    if (patErr?.includes('pattern')) errors.push('pattern');

    const unresolvedRefErr = validateSchemaValue(
      { id: 'abc', title: { $ref: 'step_1.output.title' } },
      schema,
      'args',
      'resolved',
    );
    if (unresolvedRefErr) errors.push('invalidRef');

    const unsafePayload = JSON.parse('{"id":"abc","title":"valid","__proto__":{"polluted":true}}');
    const unsafeErr = validateSchemaValue(unsafePayload, schema, 'args', 'resolved');
    if (unsafeErr) errors.push('unsafeKey');

    expect(errors).toEqual(['minLength', 'maxLength', 'pattern', 'invalidRef', 'unsafeKey']);
    expect(adapterCalls).toBe(0);
  });

  it('enforces minLength, maxLength, pattern on single string schemas and Unicode code points', () => {
    const schema = { type: 'string', minLength: 2, maxLength: 5, pattern: '^[\\p{L}\\p{Emoji_Presentation}]+$' };

    // Single emoji '😀' is 1 Unicode code point (UTF-16 length 2), so minLength: 2 must reject it
    expect(validateSchemaValue('😀', { type: 'string', minLength: 2 }, 's', 'plan')).toContain('minLength');
    // '😀' satisfies maxLength: 1 even though UTF-16 .length is 2
    expect(validateSchemaValue('😀', { type: 'string', maxLength: 1 }, 's', 'plan')).toBeNull();
    // 'Tiếng' (5 code points)
    expect(validateSchemaValue('Tiếng', { type: 'string', minLength: 5, maxLength: 5 }, 's', 'resolved')).toBeNull();
    expect(validateSchemaValue('Tiếng!', { type: 'string', maxLength: 5 }, 's', 'resolved')).toContain('maxLength');
    expect(validateSchemaValue('bad_123', { type: 'string', pattern: '^[a-z]+$' }, 's', 'plan')).toContain('pattern');
    expect(validateSchemaValue('good😀', schema, 's', 'resolved')).toBeNull();
  });

  it('enforces string constraints on nullable union type: ["string", "null"]', () => {
    const schema = { type: ['string', 'null'], minLength: 4, maxLength: 10, pattern: '^\\d{4}-\\d{2}-\\d{2}$' };

    expect(validateSchemaValue(null, schema, 'dueDate', 'plan')).toBeNull();
    expect(validateSchemaValue('2026-12-15', schema, 'dueDate', 'resolved')).toBeNull();
    expect(validateSchemaValue('ab', schema, 'dueDate', 'plan')).not.toBeNull();
    expect(validateSchemaValue('2026-12-15-extra', schema, 'dueDate', 'resolved')).not.toBeNull();
    expect(validateSchemaValue('not-a-date', schema, 'dueDate', 'resolved')).not.toBeNull();
    expect(validateSchemaValue(123, schema, 'dueDate', 'plan')).not.toBeNull();
  });

  it('validates nested arrays and objects with additionalProperties and maxProperties', () => {
    const matrixSchema = {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'array',
        minItems: 1,
        maxItems: 2,
        items: { type: 'string', minLength: 1, maxLength: 5 },
      },
    };

    expect(validateSchemaValue([['ok', 'yes']], matrixSchema, 'rows', 'resolved')).toBeNull();
    expect(validateSchemaValue([['ok', 'too-long']], matrixSchema, 'rows', 'resolved')).toContain('maxLength');
    expect(validateSchemaValue([['']], matrixSchema, 'rows', 'resolved')).toContain('minLength');

    const notionCreate = NOTION_TOOLS.find((t) => t.name === 'notion.create_page')!;
    const validId = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    const props100 = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`k${i}`, 'v']));
    const props101 = Object.fromEntries(Array.from({ length: 101 }, (_, i) => [`k${i}`, 'v']));

    expect(
      validateSchemaValue({ databaseId: validId, title: 'Ok', properties: props100 }, notionCreate.inputSchema, 'args', 'resolved'),
    ).toBeNull();
    expect(
      validateSchemaValue({ databaseId: validId, title: 'Ok', properties: props101 }, notionCreate.inputSchema, 'args', 'resolved'),
    ).toContain('maxProperties');
    expect(
      validateSchemaValue({ databaseId: validId, title: 'Ok', extraKey: 'bad' }, notionCreate.inputSchema, 'args', 'resolved'),
    ).toContain('additional property');
    // Inherited Object.prototype property name must not bypass additionalProperties: false
    expect(
      validateSchemaValue({ databaseId: validId, title: 'Ok', toString: 'bad' }, notionCreate.inputSchema, 'args', 'plan'),
    ).toContain('additional property');
  });

  it('enforces full recursive schema matching on anyOf branches', () => {
    const schema = {
      type: 'object',
      additionalProperties: false,
      anyOf: [
        {
          required: ['email'],
          properties: {
            email: { type: 'string', pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$' },
          },
        },
        {
          required: ['userId'],
          properties: {
            userId: { type: 'string', minLength: 3, pattern: '^U[0-9]+$' },
          },
        },
      ],
      properties: {
        email: { type: 'string' },
        userId: { type: 'string' },
      },
    };

    expect(validateSchemaValue({ email: 'a@example.com' }, schema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ userId: 'U123' }, schema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ email: 'not-an-email' }, schema, 'args', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({ userId: 'bad' }, schema, 'args', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({}, schema, 'args', 'resolved')).not.toBeNull();
  });

  it('allows single placeholders only in plan mode and blocks unsafe keys in placeholders and objects', () => {
    const strSchema = { type: 'string', minLength: 3 };

    expect(validateSchemaValue({ $ref: 'step_1.output.name' }, strSchema, 'title', 'plan')).toBeNull();
    expect(validateSchemaValue({ $template: 'Hi ${step_1.output.name}' }, strSchema, 'title', 'plan')).toBeNull();
    expect(validateSchemaValue({ $ref: 'step_1.output.name', extra: 1 }, strSchema, 'title', 'plan')).not.toBeNull();
    expect(validateSchemaValue({ $ref: 'step_1.output.name' }, strSchema, 'title', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({ $template: 'Hi ${step_1.output.name}' }, strSchema, 'title', 'resolved')).not.toBeNull();

    // Unsafe keys in $ref and $template
    for (const badRef of [
      { $ref: 'step_1.output.__proto__.polluted' },
      { $ref: 'step_1.output.constructor' },
      { $ref: 'step_1.output.prototype' },
      { $ref: "step_1.output['__proto__']" },
      { $template: 'Hi ${step_1.output.__proto__}' },
      { $template: 'Hi ${step_1.output.constructor}' },
      { $template: 'Hi ${step_1.output.prototype}' },
    ]) {
      expect(validateSchemaValue(badRef, strSchema, 'title', 'plan')).not.toBeNull();
    }

    // Unsafe keys and inherited prototypes on reconstructed objects
    const objSchema = { type: 'object', additionalProperties: true };
    expect(validateSchemaValue(JSON.parse('{"__proto__":{"a":1}}'), objSchema, 'args', 'plan')).not.toBeNull();
    expect(validateSchemaValue({ constructor: 'x' }, objSchema, 'args', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({ prototype: 'x' }, objSchema, 'args', 'resolved')).not.toBeNull();
    const withInherited = Object.create({ secret: 'inherited' });
    expect(validateSchemaValue(withInherited, objSchema, 'args', 'resolved')).not.toBeNull();
  });

  it('allows Unicode and spaces in $ref and $template property segments while still blocking unsafe keys, control chars, and invalid brackets', () => {
    const strSchema = { type: 'string', minLength: 1 };

    for (const validExpr of [
      'read.output.records[0].name',
      'read.output.records[0].Full Name',
      'read.output.records[0].Họ tên',
      'read.output.records[0].Tên',
      'read.output.records[0].Ngày tạo (UTC)',
      'read.output.records[0].Chi phí ($)',
    ]) {
      expect(validateSchemaValue({ $ref: validExpr }, strSchema, 'title', 'plan'), validExpr).toBeNull();
      expect(
        validateSchemaValue({ $template: `Thẻ: \${${validExpr}}` }, strSchema, 'title', 'plan'),
        `template:${validExpr}`,
      ).toBeNull();
    }

    for (const invalidExpr of [
      'read.output.records[0].__proto__',
      'read.output.records[0]. __proto__ ',
      'read.output.records[0].constructor',
      'read.output.records[0].prototype',
      "read.output.records[0]['Full Name']",
      'read.output.records[abc].Họ tên',
      'read.output.records[-1].Họ tên',
      'read.output.records[0]..Họ tên',
      'read.output.records[0].   .Họ tên',
      'read.output.records[0].Họ\ntên',
      'read.output.records[0].Họ\u0000tên',
      'read.output.records[0].Họ{tên}',
    ]) {
      expect(validateSchemaValue({ $ref: invalidExpr }, strSchema, 'title', 'plan'), invalidExpr).not.toBeNull();
    }
  });

  it('allows null for required properties whose schema permits null while rejecting missing, undefined, and non-nullable null', () => {
    const nullableRequiredSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['dueDate'],
      properties: {
        dueDate: { type: ['string', 'null'], pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
      },
    };

    expect(validateSchemaValue({ dueDate: null }, nullableRequiredSchema, 'args', 'plan')).toBeNull();
    expect(validateSchemaValue({ dueDate: null }, nullableRequiredSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ dueDate: '2026-12-15' }, nullableRequiredSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ dueDate: 'bad-date' }, nullableRequiredSchema, 'args', 'resolved')).toContain('pattern');
    expect(validateSchemaValue({}, nullableRequiredSchema, 'args', 'resolved')).toContain(
      "missing required argument 'dueDate'",
    );
    expect(validateSchemaValue({ dueDate: undefined }, nullableRequiredSchema, 'args', 'resolved')).toContain(
      "missing required argument 'dueDate'",
    );

    const anyOfNullableSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['note'],
      properties: {
        note: { anyOf: [{ type: 'string', minLength: 2 }, { type: 'null' }] },
      },
    };
    expect(validateSchemaValue({ note: null }, anyOfNullableSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ note: 'x' }, anyOfNullableSchema, 'args', 'resolved')).not.toBeNull();

    const nonNullableRequiredSchema = {
      type: 'object',
      additionalProperties: false,
      required: ['title'],
      properties: {
        title: { type: 'string', minLength: 1 },
      },
    };
    expect(validateSchemaValue({ title: null }, nonNullableRequiredSchema, 'args', 'resolved')).toContain(
      'args.title must be a string',
    );
  });

  it('handles nullable properties inside anyOf required branches and not required combinations', () => {
    const anyOfSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        dueDate: { type: ['string', 'null'] },
        title: { type: 'string', minLength: 1 },
      },
      anyOf: [{ required: ['dueDate'] }, { required: ['title'] }],
    };

    expect(validateSchemaValue({ dueDate: null }, anyOfSchema, 'args', 'plan')).toBeNull();
    expect(validateSchemaValue({ dueDate: null }, anyOfSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ title: 'Edit' }, anyOfSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({}, anyOfSchema, 'args', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({ dueDate: undefined }, anyOfSchema, 'args', 'resolved')).not.toBeNull();
    expect(validateSchemaValue({ title: null }, anyOfSchema, 'args', 'resolved')).toContain('must be a string');

    const notSchema = {
      type: 'object',
      additionalProperties: false,
      properties: {
        dueDate: { type: ['string', 'null'] },
        title: { type: 'string', minLength: 1 },
      },
      not: { required: ['dueDate', 'title'] },
    };

    expect(validateSchemaValue({ dueDate: null }, notSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ title: 'edit' }, notSchema, 'args', 'resolved')).toBeNull();
    expect(validateSchemaValue({ dueDate: null, title: 'edit' }, notSchema, 'args', 'plan')).toContain(
      'forbidden schema combination',
    );
    expect(validateSchemaValue({ dueDate: null, title: 'edit' }, notSchema, 'args', 'resolved')).toContain(
      'forbidden schema combination',
    );
  });
});
