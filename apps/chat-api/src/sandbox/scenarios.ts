import { MockLLMProvider } from '@wap/planner';
import {
  isPlainObject,
  isUnsafeObjectKey,
  validateSchemaValue,
  type JSONSchema,
  type ToolDefinition,
} from '@wap/tool-schemas';

const FAULT_OR_DESTRUCTIVE_TOOL_RE = /^(?:trigger_|delete_)/i;
const WRITE_TOOL_KEY_RE = /^(?:create_|add_|post_|update_|send_|append_|write_)/i;

function extractExternalSlug(tool: Pick<ToolDefinition, 'name' | 'service'>): string {
  if (tool.name.startsWith('ext.')) {
    const parts = tool.name.split('.');
    if (parts[1]?.trim()) return parts[1].trim();
  }
  if (tool.service.startsWith('ext.')) {
    return tool.service.slice('ext.'.length).trim();
  }
  return tool.service;
}

function extractExternalToolKey(tool: Pick<ToolDefinition, 'name'>): string {
  if (tool.name.startsWith('ext.')) {
    const parts = tool.name.split('.');
    if (parts.length >= 3) return parts.slice(2).join('.');
  }
  return tool.name;
}

function synthesizeStringValue(schema: JSONSchema, propName: string): string {
  const minLength =
    typeof schema.minLength === 'number' && Number.isFinite(schema.minLength) && schema.minLength > 0
      ? Math.floor(schema.minLength)
      : 0;
  const maxLength =
    typeof schema.maxLength === 'number' && Number.isFinite(schema.maxLength) && schema.maxLength >= 0
      ? Math.floor(schema.maxLength)
      : undefined;

  const fitLength = (raw: string, padChar = 'x'): string => {
    let out = raw;
    if (Array.from(out).length < minLength) {
      out = out.padEnd(minLength, padChar);
    }
    if (maxLength !== undefined && Array.from(out).length > maxLength) {
      out = Array.from(out).slice(0, maxLength).join('');
    }
    return out;
  };

  const lower = propName.toLowerCase();
  const base = lower.includes('email')
    ? 'sandbox-contact@example.test'
    : lower === 'id' || lower.endsWith('id')
      ? 'item-1'
      : lower === 'name' || lower.includes('title')
        ? 'Mục đồng bộ từ kết nối ngoài'
        : 'sandbox-value';

  const initial = fitLength(base);

  if (typeof schema.pattern === 'string') {
    let regex: RegExp | null = null;
    try {
      regex = new RegExp(schema.pattern, 'u');
    } catch {
      try {
        regex = new RegExp(schema.pattern);
      } catch {
        regex = null;
      }
    }
    if (regex && !regex.test(initial)) {
      const targetLen =
        maxLength !== undefined ? Math.min(Math.max(1, minLength), maxLength) : Math.max(1, minLength);
      const braceLengths: number[] = [];
      for (const m of schema.pattern.matchAll(/\{(\d+)(?:,\s*(\d*))?\}/g)) {
        const n = Number.parseInt(m[1]!, 10);
        if (Number.isFinite(n) && n > 0 && n <= 64) {
          braceLengths.push(n);
        }
      }
      const lengths = Array.from(new Set([targetLen, ...braceLengths, 1, 2, 3, 4])).filter(
        (len) => len >= minLength && (maxLength === undefined || len <= maxLength),
      );
      const candidates: Array<[string, string]> = [
        ['ABC', 'A'],
        ['abc', 'a'],
        ['123', '0'],
        ['A1', '1'],
        ['a1', '1'],
        ['item-1', '1'],
        ['AAA', 'A'],
        ['aaa', 'a'],
        ['000', '0'],
        ['a', 'a'],
        ['A', 'A'],
        ['0', '0'],
        ['2026-01-01', '0'],
        ['sandbox-value', 'x'],
      ];
      for (const len of lengths) {
        candidates.push(['A'.repeat(len), 'A']);
        candidates.push(['a'.repeat(len), 'a']);
        candidates.push(['0'.repeat(len), '0']);
        candidates.push(['A1'.repeat(Math.ceil(len / 2)).slice(0, len), '1']);
        candidates.push(['a1'.repeat(Math.ceil(len / 2)).slice(0, len), '1']);
      }
      for (const [raw, padChar] of candidates) {
        const candidate = fitLength(raw, padChar);
        const charLen = Array.from(candidate).length;
        if (
          charLen >= minLength &&
          (maxLength === undefined || charLen <= maxLength) &&
          regex.test(candidate)
        ) {
          return candidate;
        }
      }
    }
  }

  return initial;
}

function synthesizeSchemaValue(
  schema: JSONSchema | undefined,
  propName: string,
  depth: number = 0,
): unknown {
  if (!schema || typeof schema !== 'object' || depth > 4) {
    return 'sandbox-value';
  }
  if (schema.const !== undefined) {
    return schema.const;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const validEnum = schema.enum.find(
      (entry: unknown) => validateSchemaValue(entry, schema, propName, 'resolved') === null,
    );
    return validEnum !== undefined ? validEnum : schema.enum[0];
  }
  if (
    schema.default !== undefined &&
    validateSchemaValue(schema.default, schema, propName, 'resolved') === null
  ) {
    return schema.default;
  }

  const unionBranches =
    Array.isArray(schema.anyOf) && schema.anyOf.length > 0
      ? schema.anyOf
      : Array.isArray(schema.oneOf) && schema.oneOf.length > 0
        ? schema.oneOf
        : null;

  if (unionBranches) {
    const isNullBranch = (branch: unknown): boolean =>
      isPlainObject(branch) &&
      (branch.type === 'null' ||
        (Array.isArray(branch.type) && branch.type.length === 1 && branch.type[0] === 'null'));

    const orderedBranches = [
      ...unionBranches.filter((branch: unknown) => isPlainObject(branch) && !isNullBranch(branch)),
      ...unionBranches.filter((branch: unknown) => isPlainObject(branch) && isNullBranch(branch)),
    ];

    let firstNonNullCandidate: unknown;
    let hasFirstNonNull = false;

    for (const branch of orderedBranches) {
      const mergedBranch: JSONSchema = {
        ...(isPlainObject(schema.properties) && !isPlainObject(branch.properties)
          ? { properties: schema.properties }
          : {}),
        ...(schema.type !== undefined && branch.type === undefined ? { type: schema.type } : {}),
        ...(schema.additionalProperties !== undefined && branch.additionalProperties === undefined
          ? { additionalProperties: schema.additionalProperties }
          : {}),
        ...branch,
      };
      const candidate = synthesizeSchemaValue(mergedBranch, propName, depth + 1);
      if (!isNullBranch(branch) && !hasFirstNonNull) {
        firstNonNullCandidate = candidate;
        hasFirstNonNull = true;
      }
      if (validateSchemaValue(candidate, schema, propName, 'resolved') === null) {
        return candidate;
      }
    }
    if (hasFirstNonNull) {
      return firstNonNullCandidate;
    }
  }

  const type = Array.isArray(schema.type)
    ? (schema.type.find((t: unknown) => t !== 'null') ?? schema.type[0])
    : schema.type;

  if (type === 'null') {
    return null;
  }
  if (type === 'integer' || type === 'number') {
    const min = typeof schema.minimum === 'number' ? schema.minimum : 1;
    const max = typeof schema.maximum === 'number' ? schema.maximum : min + 10;
    const base = Math.min(Math.max(1, min), max);
    return type === 'integer' ? Math.ceil(base) : base;
  }
  if (type === 'boolean') {
    return true;
  }
  if (type === 'array') {
    if (typeof schema.maxItems === 'number' && schema.maxItems <= 0) {
      return [];
    }
    const minItems = typeof schema.minItems === 'number' ? Math.floor(schema.minItems) : 1;
    const rawCount = Math.min(10, Math.max(1, minItems));
    const count =
      typeof schema.maxItems === 'number' && schema.maxItems >= 0
        ? Math.min(rawCount, Math.floor(schema.maxItems))
        : rawCount;
    return Array.from({ length: count }, (_, idx) => {
      const itemSchema = Array.isArray(schema.items)
        ? (schema.items[idx] ?? schema.items[0])
        : schema.items;
      return synthesizeSchemaValue(itemSchema, propName, depth + 1);
    });
  }
  if (
    type === 'object' ||
    (!type && (schema.properties !== undefined || Array.isArray(schema.required)))
  ) {
    const obj: Record<string, unknown> = {};
    const props: Record<string, JSONSchema | undefined> = isPlainObject(schema.properties)
      ? (schema.properties as Record<string, JSONSchema | undefined>)
      : {};
    const req = Array.isArray(schema.required) ? schema.required : [];
    for (const key of req) {
      if (typeof key !== 'string' || isUnsafeObjectKey(key)) continue;
      obj[key] = synthesizeSchemaValue(
        isPlainObject(props[key]) ? props[key] : undefined,
        key,
        depth + 1,
      );
    }
    if (typeof schema.minProperties === 'number' && Object.keys(obj).length < schema.minProperties) {
      for (const key of Object.keys(props)) {
        if (isUnsafeObjectKey(key) || Object.hasOwn(obj, key)) continue;
        obj[key] = synthesizeSchemaValue(
          isPlainObject(props[key]) ? props[key] : undefined,
          key,
          depth + 1,
        );
        if (Object.keys(obj).length >= schema.minProperties) break;
      }
    }
    return obj;
  }

  return synthesizeStringValue(schema, propName);
}

function buildExternalStepArgs(
  tool: ToolDefinition,
  preferredValues: Record<string, unknown>,
): Record<string, unknown> {
  const schema = tool.inputSchema;
  const props = schema?.properties;
  const required = Array.isArray(schema?.required) ? schema.required : [];
  const args: Record<string, unknown> = {};

  if (props && typeof props === 'object') {
    for (const [key, val] of Object.entries(preferredValues)) {
      if (isUnsafeObjectKey(key)) continue;
      if (Object.hasOwn(props, key) && val !== undefined) {
        const propSchema = props[key];
        if (
          !propSchema ||
          typeof propSchema !== 'object' ||
          validateSchemaValue(val, propSchema, key, 'resolved') === null
        ) {
          args[key] = val;
        } else {
          args[key] = synthesizeSchemaValue(propSchema, key);
        }
      }
    }
    for (const reqKey of required) {
      if (typeof reqKey !== 'string' || isUnsafeObjectKey(reqKey)) continue;
      if (!Object.hasOwn(args, reqKey)) {
        args[reqKey] = synthesizeSchemaValue(props[reqKey], reqKey);
      }
    }
  } else if (schema?.additionalProperties !== false) {
    for (const [key, val] of Object.entries(preferredValues)) {
      if (isUnsafeObjectKey(key)) continue;
      if (val !== undefined) {
        args[key] = val;
      }
    }
    for (const reqKey of required) {
      if (typeof reqKey !== 'string' || isUnsafeObjectKey(reqKey)) continue;
      if (!Object.hasOwn(args, reqKey)) {
        args[reqKey] = synthesizeSchemaValue(undefined, reqKey);
      }
    }
  }

  if (
    schema &&
    (Array.isArray(schema.anyOf) || Array.isArray(schema.oneOf)) &&
    validateSchemaValue(args, schema, 'input', 'resolved') !== null
  ) {
    const synthesized = synthesizeSchemaValue(schema, 'input');
    if (isPlainObject(synthesized)) {
      for (const [k, v] of Object.entries(synthesized)) {
        if (!isUnsafeObjectKey(k) && !Object.hasOwn(args, k)) {
          args[k] = v;
        }
      }
    }
  }

  return args;
}

function pickPreferredExternalTool(tools: readonly ToolDefinition[], promptText: string): ToolDefinition {
  const normalizedPrompt = promptText.toLowerCase();
  const safeTools = tools.filter((t) => !FAULT_OR_DESTRUCTIVE_TOOL_RE.test(extractExternalToolKey(t)));
  const candidates = safeTools.length > 0 ? safeTools : [...tools];

  const explicitlyNamed = tools.find((tool) => {
    const key = extractExternalToolKey(tool).toLowerCase();
    return normalizedPrompt.includes(tool.name.toLowerCase()) || normalizedPrompt.includes(key);
  });
  if (explicitlyNamed) return explicitlyNamed;

  const createContact = candidates.find((t) => /^create_contact$/i.test(extractExternalToolKey(t)));
  if (createContact) return createContact;

  const createItem = candidates.find((t) => /^create_?item$/i.test(extractExternalToolKey(t)));
  if (createItem) return createItem;

  const writeTool = candidates.find((t) => WRITE_TOOL_KEY_RE.test(extractExternalToolKey(t)));
  if (writeTool) return writeTool;

  return candidates[0]!;
}

function createExternalConnectorsSandboxProvider(): MockLLMProvider {
  const mockProvider = new MockLLMProvider();
  mockProvider.generatePlan = async (input) => {
    const extTools = (input.toolCatalog ?? []).filter(
      (tool) => tool.name.startsWith('ext.') || tool.service.startsWith('ext.'),
    );

    if (extTools.length === 0) {
      return JSON.stringify({
        kind: 'clarification',
        question: 'Chưa có công cụ từ kết nối ngoài nào khả dụng trong không gian làm việc này.',
      });
    }

    const rawUserMessage = (input as { userMessage?: unknown }).userMessage;
    const userTexts = [
      ...(input.conversationHistory ?? [])
        .filter(
          (message) =>
            message.role === 'user' &&
            !message.content.includes('<search_results>') &&
            !message.content.startsWith('Your previous response failed validation'),
        )
        .map((message) => message.content),
      ...(typeof rawUserMessage === 'string' ? [rawUserMessage] : []),
    ];
    const latestUserText = userTexts.at(-1) ?? '';

    // (a) OpenAPI HTTP 202 async job -> 1-step terminal plan (no downstream dependencies)
    if (/\b202\b|async|startAsyncJob|start_async_job|tác vụ bất đồng bộ/i.test(latestUserText)) {
      const asyncTool =
        extTools.find((t) => /^start_?async_?job$/i.test(extractExternalToolKey(t))) ??
        extTools.find((t) => /async|job/i.test(extractExternalToolKey(t)));
      if (asyncTool) {
        const slug = extractExternalSlug(asyncTool);
        const toolKey = extractExternalToolKey(asyncTool);
        return JSON.stringify({
          kind: 'plan',
          thinking: 'Khởi tạo tác vụ bất đồng bộ trên kết nối ngoài để chờ đối chiếu HTTP 202.',
          summary: `Khởi tạo tác vụ bất đồng bộ (${slug})`,
          warnings: [],
          steps: [
            {
              id: 'step_1',
              tool: asyncTool.name,
              description: `Chạy tác vụ bất đồng bộ (${toolKey}) qua ${slug}`,
              args: buildExternalStepArgs(asyncTool, { jobKind: 'reconcile_demo' }),
              dependsOn: [],
            },
          ],
        });
      }
    }

    // Group active ext.* tools cleanly by connector slug without hardcoding any slug name
    const bySlug = new Map<string, ToolDefinition[]>();
    for (const tool of extTools) {
      const slug = extractExternalSlug(tool);
      const list = bySlug.get(slug) ?? [];
      list.push(tool);
      bySlug.set(slug, list);
    }

    // (b) 2-connector workflow (MCP + OpenAPI, or any 2 distinct external connectors)
    const slugEntries = [...bySlug.entries()];
    if (slugEntries.length >= 2) {
      const mcpGroup =
        slugEntries.find(([, group]) =>
          group.some((t) => /^create_contact$/i.test(extractExternalToolKey(t))),
        ) ?? slugEntries[0]!;
      const restGroup =
        slugEntries.find(
          ([slug, group]) =>
            slug !== mcpGroup[0] &&
            group.some((t) => /^create_?item$/i.test(extractExternalToolKey(t))),
        ) ?? slugEntries.find(([slug]) => slug !== mcpGroup[0])!;

      const step1Tool = pickPreferredExternalTool(mcpGroup[1], latestUserText);
      const step2Tool = pickPreferredExternalTool(restGroup[1], latestUserText);

      // Concrete schema-valid arguments satisfy AIPlanner & strict Task 3F approval validator
      // (unresolved $ref/$template values on approval-required ext.* steps are rejected pre-approval).
      const step1Args = buildExternalStepArgs(step1Tool, {
        email: 'sandbox-contact@example.test',
        name: 'Liên hệ Sandbox',
        text: 'Ghi chú từ kết nối ngoài',
      });
      const step2Args = buildExternalStepArgs(step2Tool, {
        name: 'Mục đồng bộ giữa 2 kết nối ngoài',
        email: 'sandbox-item@example.test',
        jobKind: 'reconcile_demo',
        text: 'Đồng bộ từ bước 1',
      });

      return JSON.stringify({
        kind: 'plan',
        thinking: 'Thực hiện quy trình liên kết 2 kết nối ngoài qua công cụ đã được duyệt.',
        summary: `Đồng bộ dữ liệu giữa ${mcpGroup[0]} và ${restGroup[0]}`,
        warnings: [],
        steps: [
          {
            id: 'step_1',
            tool: step1Tool.name,
            description: `Thực hiện ${extractExternalToolKey(step1Tool)} trên ${mcpGroup[0]}`,
            args: step1Args,
            dependsOn: [],
          },
          {
            id: 'step_2',
            tool: step2Tool.name,
            description: `Thực hiện ${extractExternalToolKey(step2Tool)} trên ${restGroup[0]}`,
            args: step2Args,
            dependsOn: ['step_1'],
          },
        ],
      });
    }

    // (c) Single external connector fallback
    const [singleSlug, singleTools] = slugEntries[0]!;
    const chosen = pickPreferredExternalTool(singleTools, latestUserText);
    const chosenKey = extractExternalToolKey(chosen);
    return JSON.stringify({
      kind: 'plan',
      thinking: 'Thực thi thao tác trên kết nối ngoài khả dụng trong không gian làm việc.',
      summary: `Thực hiện ${chosenKey} trên ${singleSlug}`,
      warnings: [],
      steps: [
        {
          id: 'step_1',
          tool: chosen.name,
          description: `Thực hiện ${chosenKey} trên ${singleSlug}`,
          args: buildExternalStepArgs(chosen, {
            email: 'sandbox-contact@example.test',
            name: 'Mục từ kết nối ngoài',
            jobKind: 'reconcile_demo',
            text: 'Ghi chú từ kết nối ngoài',
          }),
          dependsOn: [],
        },
      ],
    });
  };
  return mockProvider;
}

export function createSandboxProvider(scenario?: string) {
  if (scenario === 'external_connectors') {
    return createExternalConnectorsSandboxProvider();
  }
  const mockProvider = new MockLLMProvider();
  if(scenario==='slack_read'){
    mockProvider.generatePlan=async input=>{
      const content=input.conversationHistory.at(-1)?.content??'';
      const history=content.includes('C_FIXTURE');
      return JSON.stringify({kind:'plan',thinking:'Read only after approval',summary:history?'Đọc tin Slack bạn chọn':'Liệt kê kênh Slack',warnings:[],
        steps:[{id:'step_1',tool:history?'myslack.conversations_history':'myslack.conversations_list',description:history?'Đọc10tin ở kênh C_FIXTURE':'Liệt kê kênh',args:history?{channel:'C_FIXTURE',limit:10}:{limit:10},dependsOn:[]}]});
    };
    return mockProvider;
  }
  if (scenario === 'gmail') {
    const responses = [
      { kind: 'search', calls: [{ tool: 'gmail.search_threads', args: { query: 'Họp nhóm ATI', limit: 10 } }] },
      { kind: 'plan', thinking: 'Trả lời luồng thư đã tìm thấy.', summary: 'Trả lời thư họp nhóm ATI', warnings: [],
        steps: [{ id: 'gmail_reply', tool: 'gmail.reply', description: 'Trả lời Lan về buổi họp', args: { threadId: 'gmail-thread-1', to: ['lan@example.com'], body: 'Mình đồng ý, hẹn gặp lúc 9 giờ.' }, dependsOn: [] }] },
    ];
    mockProvider.setPlanResponses(responses);
    const fallback = mockProvider.generatePlan.bind(mockProvider);
    // Each browser conversation starts with a search; another user's request
    // must not consume a global sequence of canned responses.
    mockProvider.generatePlan = async input => Array.isArray(input.conversationHistory)
      ? JSON.stringify(responses[input.conversationHistory.at(-1)?.content.includes('<search_results>') ? 1 : 0])
      : fallback(input);
    return mockProvider;
  }
  if (scenario === 'mycalendar') {
    const responses = [
      { kind: 'search', calls: [{ tool: 'mycalendar.list_calendars', args: { query: '' } }] },
      {
        kind: 'plan',
        thinking: 'Tạo sự kiện trong lịch cá nhân.',
        summary: 'Tạo sự kiện lịch cá nhân',
        warnings: [],
        steps: [
          {
            id: 'create_event',
            tool: 'mycalendar.create_event',
            description: 'Tạo sự kiện họp',
            args: {
              calendarId: 'user@example.com',
              summary: 'Họp việc riêng',
              start: '2026-10-28T09:00:00+07:00',
              end: '2026-10-28T10:00:00+07:00',
            },
            dependsOn: [],
          },
        ],
      },
    ];
    mockProvider.setPlanResponses(responses);
    const fallback = mockProvider.generatePlan.bind(mockProvider);
    mockProvider.generatePlan = async (input) => {
      if (!Array.isArray(input.conversationHistory)) return fallback(input);
      const last = input.conversationHistory.at(-1)?.content ?? '';
      const allUserText = [
        (input as any).userMessage ?? '',
        ...input.conversationHistory.filter((m) => m.role === 'user').map((m) => m.content),
      ].join('\n');
      if (last.includes('<search_results>')) {
        let calId = 'c_work@group.calendar.google.com';
        if (last.includes('c_work@group.calendar.google.com')) {
          calId = 'c_work@group.calendar.google.com';
        } else if (last.includes('user@example.com')) {
          calId = 'user@example.com';
        } else {
          const match = last.match(/"id":\s*"([^"]+)"/);
          if (match?.[1]) calId = match[1];
        }
        if (/Daily Standup|Google Meet/i.test(allUserText)) {
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Tạo lịch họp Daily Standup định kỳ kèm phòng họp Google Meet.',
            summary: 'Tạo lịch họp Daily Standup kèm Google Meet',
            warnings: [
              'Sự kiện "Daily Standup Kỹ thuật" (2026-10-28T09:00:00+07:00 - 2026-10-28T09:30:00+07:00) trùng giờ với: Họp giao ban (09:00 - 09:30). Gợi ý khung giờ trống trong ngày: 10:30–11:30, 11:30–12:30.',
            ],
            steps: [
              {
                id: 'create_event',
                tool: 'mycalendar.create_event',
                description: 'Tạo lịch họp Daily Standup Kỹ thuật',
                args: {
                  calendarId: calId,
                  summary: 'Daily Standup Kỹ thuật',
                  start: '2026-10-28T09:00:00+07:00',
                  end: '2026-10-28T09:30:00+07:00',
                  location: 'Phòng họp Tầng 5',
                  description: 'Cập nhật tiến độ Sprint',
                  createMeetLink: true,
                  recurrence: 'WEEKDAYS',
                },
                dependsOn: [],
              },
            ],
          });
        }
        return JSON.stringify({
          kind: 'plan',
          thinking: 'Tạo sự kiện trong lịch cá nhân.',
          summary: 'Tạo sự kiện lịch cá nhân',
          warnings: [],
          steps: [
            {
              id: 'create_event',
              tool: 'mycalendar.create_event',
              description: 'Tạo sự kiện họp',
              args: {
                calendarId: calId,
                summary: 'Họp việc riêng',
                start: '2026-10-28T09:00:00+07:00',
                end: '2026-10-28T10:00:00+07:00',
              },
              dependsOn: [],
            },
          ],
        });
      }
      return JSON.stringify(responses[0]);
    };
    return mockProvider;
  }
  if (scenario === 'mysheets') {
    const responses = [
      { kind: 'search', calls: [{ tool: 'mysheets.list_spreadsheets', args: { query: '' } }] },
      {
        kind: 'plan',
        thinking: 'Thêm dòng vào bảng tính cá nhân.',
        summary: 'Thêm dòng vào bảng tính cá nhân',
        warnings: [],
        steps: [
          {
            id: 'append_row',
            tool: 'mysheets.append_rows',
            description: 'Thêm dòng mới vào bảng tính',
            args: {
              spreadsheetId: 'sheet-personal-1',
              sheet: 'Sheet1',
              rows: [['Slide bảo vệ', '05/11']],
            },
            dependsOn: [],
          },
        ],
      },
    ];
    mockProvider.setPlanResponses(responses);
    const fallback = mockProvider.generatePlan.bind(mockProvider);
    mockProvider.generatePlan = async (input) => {
      if (!Array.isArray(input.conversationHistory)) return fallback(input);
      const userPrompt =
        input.conversationHistory
          .filter((m) => m.role === 'user' && !m.content.includes('<search_results>'))
          .at(-1)?.content ?? '';
      const isClosedLoop = /quy trình khép kín|Sprint 15/i.test(userPrompt);
      const last = input.conversationHistory.at(-1)?.content ?? '';
      if (last.includes('<search_results>')) {
        let sheetId = 'sheet-personal-1';
        const match = last.match(/"id":\s*"([^"]+)"/);
        if (match?.[1]) sheetId = match[1];
        if (isClosedLoop) {
          return JSON.stringify({
            kind: 'plan',
            thinking: 'Thực hiện quy trình khép kín 2 chiều trên bảng tính cá nhân.',
            summary: 'Tra cứu, Upsert, cập nhật cột chọn lọc và tạo tab Sprint 15',
            warnings: [],
            steps: [
              {
                id: 'search_step',
                tool: 'mysheets.search_rows',
                description: 'Lọc các dòng đã hoàn thành trong Sheet1',
                args: {
                  spreadsheetId: sheetId,
                  sheet: 'Sheet1',
                  column: 'Status',
                  operator: 'equals',
                  value: 'Done',
                  limit: 10,
                },
                dependsOn: [],
              },
              {
                id: 'upsert_step',
                tool: 'mysheets.append_rows',
                description: 'Đồng bộ dòng công việc (Upsert chống trùng khóa)',
                args: {
                  spreadsheetId: sheetId,
                  sheet: 'Sheet1',
                  rows: [['Write spec', 'In Review'], ['Slide bảo vệ', '05/11']],
                  deduplicate: true,
                  onDuplicate: 'update',
                },
                dependsOn: ['search_step'],
              },
              {
                id: 'update_step',
                tool: 'mysheets.update_rows',
                description: 'Cập nhật trạng thái dòng Write spec',
                args: {
                  spreadsheetId: sheetId,
                  sheet: 'Sheet1',
                  updates: [
                    {
                      matchColumn: 'Task',
                      matchValue: 'Write spec',
                      values: { Status: 'Verified' },
                    },
                  ],
                },
                dependsOn: ['upsert_step'],
              },
              {
                id: 'create_tab_step',
                tool: 'mysheets.create_sheet',
                description: 'Tạo trang tính Sprint 15 mới',
                args: {
                  spreadsheetId: sheetId,
                  title: 'Sprint 15',
                  headers: ['Mã thẻ', 'Trạng thái'],
                },
                dependsOn: ['update_step'],
              },
            ],
          });
        }
        return JSON.stringify({
          kind: 'plan',
          thinking: 'Thêm dòng vào bảng tính cá nhân.',
          summary: 'Thêm dòng vào bảng tính cá nhân',
          warnings: [],
          steps: [
            {
              id: 'append_row',
              tool: 'mysheets.append_rows',
              description: 'Thêm dòng mới vào bảng tính',
              args: {
                spreadsheetId: sheetId,
                sheet: 'Sheet1',
                rows: [['Slide bảo vệ', '05/11']],
              },
              dependsOn: [],
            },
          ],
        });
      }
      return JSON.stringify(responses[0]);
    };
    return mockProvider;
  }
  if (scenario === 'answer') {
    // Select by this conversation's context, not a global counter shared by users.
    mockProvider.generatePlan = async input => {
      if (input.conversationHistory.some(message => message.content.includes('<previous_answer>'))) return JSON.stringify({
        kind: 'plan', thinking: 'Send summary', summary: 'Gửi tóm tắt vào Slack', warnings: [],
        steps: [{ id: 'send', tool: 'slack.send_message', description: 'Gửi tóm tắt',
          args: { channel: '#general', text: 'Notion: ATI Review' }, dependsOn: [] }],
      });
      if (input.conversationHistory.at(-1)?.content.includes('<search_results>')) return JSON.stringify({
        kind: 'answer', text: 'Notion: ATI Review — In progress.\n<b>x</b> https://a.example',
      });
      return JSON.stringify({ kind: 'search', calls: [{ tool: 'notion.query_database', args: { databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', query: '' } }] });
    };
    return mockProvider;
  }
    const sandboxPlan = {
        kind: 'plan',
        thinking: 'Khảo sát board Frontend trên Trello và kênh Slack #general. Lập kế hoạch tạo task sửa CSS, gán thành viên Minh và thông báo hoàn tất lên Slack.',
        summary: 'Tạo thẻ Trello sửa CSS, gán Minh và thông báo kênh Slack #general',
        steps: [
          {
            id: 'step_1',
            tool: 'trello.create_card',
            description: 'Tạo thẻ "Sửa lỗi responsive CSS" trên list To Do',
            args: { listId: 'list_frontend_todo', title: 'Sửa lỗi responsive CSS' },
            dependsOn: [],
          },
          {
            id: 'step_2',
            tool: 'trello.add_member',
            description: 'Gán thành viên Minh vào thẻ vừa tạo',
            args: { cardId: { $ref: 'step_1.output.id' }, memberId: 'member_minh_dev' },
            dependsOn: ['step_1'],
          },
          {
            id: 'step_3',
            tool: 'slack.send_message',
            description: 'Gửi tin nhắn thông báo lên kênh Slack #general',
            args: { channel: '#general', text: { $template: 'Đã tạo task mới cho Minh: ${step_1.output.url}' } },
            dependsOn: ['step_1'],
          },
        ],
        warnings: [],
      };
    const threeServicePlan = {
      kind: 'plan',
      thinking: 'Tạo issue GitHub, chuyển liên kết vào thẻ Trello, rồi thông báo cả hai liên kết qua Slack.',
      summary: 'Tạo issue GitHub, thẻ Trello liên kết và thông báo Slack',
      steps: [
        {
          id: 'step_1', tool: 'github.create_issue',
          description: 'Tạo issue trong repository được cấp quyền',
          args: { repo: 'owner/repo', title: 'Sửa lỗi responsive CSS' }, dependsOn: [],
        },
        {
          id: 'step_2', tool: 'trello.create_card',
          description: 'Tạo thẻ Trello dẫn tới GitHub issue',
          args: { listId: 'list_frontend_todo', title: 'Sửa lỗi responsive CSS', desc: { $template: 'Theo dõi GitHub issue: ${step_1.output.url}' } },
          dependsOn: ['step_1'],
        },
        {
          id: 'step_3', tool: 'slack.send_message',
          description: 'Thông báo issue GitHub và thẻ Trello',
          args: { channel: '#general', text: { $template: 'Issue: ${step_1.output.url}; Trello: ${step_2.output.url}' } },
          dependsOn: ['step_1', 'step_2'],
        },
      ],
      warnings: [],
    };
  const sheetsPlan = {
    kind: 'plan', thinking: 'Đọc bảng tính thử nghiệm, thêm dòng và báo vùng cập nhật qua Slack.',
    summary: 'Đọc và thêm dòng Google Sheets, thông báo Slack', warnings: [],
    steps: [
      { id: 'step_1', tool: 'sheets.read_range', description: 'Đọc tab Tasks', args: { spreadsheetId: 'spreadsheet_fixture_123456', range: 'Tasks!A1:B3', limit: 3 }, dependsOn: [] },
      { id: 'step_2', tool: 'sheets.append_rows', description: 'Thêm dòng vào tab Tasks', args: { spreadsheetId: 'spreadsheet_fixture_123456', sheet: 'Tasks', rows: [['Sandbox task']] }, dependsOn: ['step_1'] },
      { id: 'step_3', tool: 'slack.send_message', description: 'Thông báo vùng đã cập nhật', args: { channel: '#general', text: { $template: 'Đã thêm dòng vào Google Sheets: ${step_2.output.updatedRange}' } }, dependsOn: ['step_2'] },
    ],
  };
  const calendarPlan = {
    kind: 'plan', thinking: 'Tạo sự kiện trong lịch thử nghiệm đã tìm thấy, rồi gửi liên kết và giờ bắt đầu qua Slack.',
    summary: 'Tạo lịch họp Google Calendar và thông báo Slack', warnings: [],
    steps: [
      { id: 'step_1', tool: 'calendar.create_event', description: 'Tạo sự kiện review', args: { calendarId: 'ati@group.calendar.google.com', summary: 'ATI Review', start: '2026-10-09T15:00:00+07:00', end: '2026-10-09T16:00:00+07:00' }, dependsOn: [] },
      { id: 'step_2', tool: 'slack.send_message', description: 'Thông báo liên kết và giờ bắt đầu', args: { channel: '#general', text: { $template: 'Lịch họp: ${step_1.output.url}; bắt đầu: ${step_1.output.start}' } }, dependsOn: ['step_1'] },
    ],
  };
  const notionPlan = {
    kind: 'plan', thinking: 'Tạo page trong database Notion đã tìm thấy, rồi chuyển URL vào thông báo Slack.',
    summary: 'Tạo biên bản Notion và thông báo Slack', warnings: [],
    steps: [
      { id: 'step_1', tool: 'notion.create_page', description: 'Tạo biên bản ATI', args: { databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', title: 'ATI Review', content: 'Biên bản thử nghiệm sandbox' }, dependsOn: [] },
      { id: 'step_2', tool: 'slack.send_message', description: 'Thông báo liên kết biên bản', args: { channel: '#general', text: { $template: 'Biên bản: ${step_1.output.url}' } }, dependsOn: ['step_1'] },
    ],
  };
  const telegramPlan = {
    kind: 'plan', thinking: 'Gửi văn bản vào chat Telegram đã tìm thấy, rồi chuyển messageId qua Slack.',
    summary: 'Gửi Telegram và thông báo mã tin nhắn qua Slack', warnings: [],
    steps: [
      { id: 'step_1', tool: 'telegram.send_message', description: 'Gửi văn bản thuần', args: { chatId: '-1001234567890', text: 'ATI Test sandbox' }, dependsOn: [] },
      { id: 'step_2', tool: 'slack.send_message', description: 'Thông báo mã tin nhắn', args: { channel: '#general', text: { $template: 'Telegram message: ${step_1.output.messageId}' } }, dependsOn: ['step_1'] },
    ],
  };
  const jiraPlan = {
    kind: 'plan', thinking: 'Tạo ticket Jira trong project đã tìm thấy và chuyển key/URL sang thông báo Slack.',
    summary: 'Tạo ticket Jira và thông báo Slack', warnings: [],
    steps: [
      { id: 'step_1', tool: 'jira.create_issue', description: 'Tạo ticket lỗi đăng nhập', args: { projectKey: 'ATI', summary: 'Login bug', description: 'Mô tả thuần trong sandbox' }, dependsOn: [] },
      { id: 'step_2', tool: 'slack.send_message', description: 'Thông báo key và liên kết ticket', args: { channel: '#general', text: { $template: 'Jira: ${step_1.output.key}; ${step_1.output.url}' } }, dependsOn: ['step_1'] },
    ],
  };
  const fourServicePlan = {
    kind: 'plan',
    thinking: 'Tạo ticket sự cố trên Jira, lập trang biên bản trên Notion kèm mã và liên kết Jira, gửi cảnh báo trực ca qua Telegram, rồi đăng tổng hợp vào kênh Slack.',
    summary: 'Điều phối sự cố qua 4 dịch vụ: Jira, Notion, Telegram và Slack',
    warnings: [],
    steps: [
      {
        id: 'step_1',
        tool: 'jira.create_issue',
        description: 'Tạo ticket sự cố thanh toán P1 trên Jira',
        args: { projectKey: 'ATI', summary: 'Sự cố thanh toán P1', description: 'Mô tả sự cố P1 trong sandbox' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'notion.create_page',
        description: 'Lập trang biên bản sự cố trên Notion dẫn tới Jira',
        args: {
          databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          title: 'Biên bản sự cố P1',
          content: { $template: 'Theo dõi Jira ${step_1.output.key}: ${step_1.output.url}' },
        },
        dependsOn: ['step_1'],
      },
      {
        id: 'step_3',
        tool: 'telegram.send_message',
        description: 'Gửi cảnh báo trực ca qua Telegram kèm liên kết biên bản',
        args: {
          chatId: '-1001234567890',
          text: { $template: 'Cảnh báo trực ca ${step_1.output.key}: ${step_2.output.url}' },
        },
        dependsOn: ['step_1', 'step_2'],
      },
      {
        id: 'step_4',
        tool: 'slack.send_message',
        description: 'Thông báo tổng hợp 4 dịch vụ vào kênh Slack #general',
        args: {
          channel: '#general',
          text: { $template: 'Jira: ${step_1.output.key} (${step_1.output.url}); Notion: ${step_2.output.url}; Telegram: ${step_3.output.messageId}' },
        },
        dependsOn: ['step_1', 'step_2', 'step_3'],
      },
    ],
  };
  const fiveServicePlan = {
    kind: 'plan',
    thinking: 'Tạo ticket phát hành trên Jira, mở issue theo dõi trên GitHub, tạo thẻ triển khai trên Trello, ghi dòng theo dõi vào Google Sheets và báo tổng hợp lên kênh Slack.',
    summary: 'Đồng bộ phát hành Sprint qua 5 dịch vụ: Jira, GitHub, Trello, Sheets và Slack',
    warnings: [],
    steps: [
      {
        id: 'step_1',
        tool: 'jira.create_issue',
        description: 'Tạo ticket phát hành trên Jira',
        args: { projectKey: 'ATI', summary: 'Release Sprint 15', description: 'Phát hành phiên bản mới' },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'github.create_issue',
        description: 'Mở issue phát hành trên GitHub tham chiếu Jira',
        args: {
          repo: 'owner/repo',
          title: 'Release checklist Sprint 15',
          body: { $template: 'Theo dõi Jira ${step_1.output.key}: ${step_1.output.url}' },
        },
        dependsOn: ['step_1'],
      },
      {
        id: 'step_3',
        tool: 'trello.create_card',
        description: 'Tạo thẻ triển khai trên Trello đính kèm link GitHub',
        args: {
          listId: 'list_frontend_todo',
          title: 'Triển khai Release Sprint 15',
          desc: { $template: 'Jira: ${step_1.output.key} | GitHub: ${step_2.output.url}' },
        },
        dependsOn: ['step_1', 'step_2'],
      },
      {
        id: 'step_4',
        tool: 'sheets.append_rows',
        description: 'Ghi nhật ký phát hành vào bảng tính Google Sheets',
        args: {
          spreadsheetId: 'spreadsheet_fixture_123456',
          sheet: 'Tasks',
          rows: [[{ $template: '${step_1.output.key}' }, { $template: '${step_3.output.url}' }]],
        },
        dependsOn: ['step_1', 'step_3'],
      },
      {
        id: 'step_5',
        tool: 'slack.send_message',
        description: 'Thông báo tổng hợp 5 dịch vụ lên kênh Slack #general',
        args: {
          channel: '#general',
          text: { $template: 'Release ${step_1.output.key}: GitHub=${step_2.output.url}; Trello=${step_3.output.url}; Sheets=${step_4.output.updatedRange}' },
        },
        dependsOn: ['step_1', 'step_2', 'step_3', 'step_4'],
      },
    ],
  };
  const nineServicePlan = {
    kind: 'plan',
    thinking: 'Điều phối quy trình liên thông qua đủ 9 dịch vụ: tạo lịch họp Google Calendar, tạo ticket Jira, mở issue GitHub, tạo thẻ Trello, lập biên bản Notion, ghi dòng nhật ký Google Sheets, gửi email báo cáo Gmail, bắn cảnh báo Telegram và đăng tổng hợp lên Slack.',
    summary: 'Điều phối liên thông toàn diện 9 dịch vụ từ lịch họp đến báo cáo tổng hợp',
    warnings: [],
    steps: [
      {
        id: 'step_1',
        tool: 'calendar.create_event',
        description: 'Tạo lịch họp khẩn xử lý sự cố trên Google Calendar',
        args: {
          calendarId: 'ati@group.calendar.google.com',
          summary: 'Họp khẩn sự cố P1',
          start: '2026-10-09T15:00:00+07:00',
          end: '2026-10-09T16:00:00+07:00',
        },
        dependsOn: [],
      },
      {
        id: 'step_2',
        tool: 'jira.create_issue',
        description: 'Tạo ticket sự cố trên Jira kèm liên kết lịch họp',
        args: {
          projectKey: 'ATI',
          summary: 'Sự cố thanh toán P1',
          description: { $template: 'Lịch họp khẩn: ${step_1.output.url}' },
        },
        dependsOn: ['step_1'],
      },
      {
        id: 'step_3',
        tool: 'github.create_issue',
        description: 'Mở issue kỹ thuật trên GitHub tham chiếu mã Jira',
        args: {
          repo: 'owner/repo',
          title: 'Hotfix sự cố thanh toán P1',
          body: { $template: 'Theo dõi Jira ${step_2.output.key}: ${step_2.output.url}' },
        },
        dependsOn: ['step_2'],
      },
      {
        id: 'step_4',
        tool: 'trello.create_card',
        description: 'Tạo thẻ theo dõi trên Trello đính kèm GitHub issue',
        args: {
          listId: 'list_frontend_todo',
          title: 'Theo dõi vá lỗi thanh toán P1',
          desc: { $template: 'GitHub: ${step_3.output.url} | Jira: ${step_2.output.key}' },
        },
        dependsOn: ['step_2', 'step_3'],
      },
      {
        id: 'step_5',
        tool: 'notion.create_page',
        description: 'Lập trang biên bản sự cố trên Notion tổng hợp các liên kết',
        args: {
          databaseId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
          title: 'Biên bản sự cố P1',
          content: { $template: 'Jira: ${step_2.output.url} | GitHub: ${step_3.output.url} | Trello: ${step_4.output.url}' },
        },
        dependsOn: ['step_2', 'step_3', 'step_4'],
      },
      {
        id: 'step_6',
        tool: 'sheets.append_rows',
        description: 'Ghi dòng nhật ký SLA vào bảng tính Google Sheets',
        args: {
          spreadsheetId: 'spreadsheet_fixture_123456',
          sheet: 'Tasks',
          rows: [[{ $template: '${step_2.output.key}' }, { $template: '${step_5.output.url}' }]],
        },
        dependsOn: ['step_2', 'step_5'],
      },
      {
        id: 'step_7',
        tool: 'gmail.send_message',
        description: 'Gửi email báo cáo ban điều hành qua Gmail',
        args: {
          to: ['oncall@ati.local'],
          subject: 'Báo cáo sự cố thanh toán P1',
          body: { $template: 'Biên bản Notion: ${step_5.output.url} | Vùng Sheets: ${step_6.output.updatedRange}' },
        },
        dependsOn: ['step_5', 'step_6'],
      },
      {
        id: 'step_8',
        tool: 'telegram.send_message',
        description: 'Gửi cảnh báo trực ca qua Telegram kèm mã thư Gmail',
        args: {
          chatId: '-1001234567890',
          text: { $template: 'Cảnh báo ${step_2.output.key}: Biên bản ${step_5.output.url} | Email ${step_7.output.id}' },
        },
        dependsOn: ['step_2', 'step_5', 'step_7'],
      },
      {
        id: 'step_9',
        tool: 'slack.send_message',
        description: 'Đăng bản tổng hợp toàn bộ 9 dịch vụ vào kênh Slack #general',
        args: {
          channel: '#general',
          text: { $template: 'Calendar: ${step_1.output.url}; Jira: ${step_2.output.key}; GitHub: ${step_3.output.url}; Trello: ${step_4.output.url}; Notion: ${step_5.output.url}; Sheets: ${step_6.output.updatedRange}; Gmail: ${step_7.output.id}; Telegram: ${step_8.output.messageId}' },
        },
        dependsOn: ['step_1', 'step_2', 'step_3', 'step_4', 'step_5', 'step_6', 'step_7', 'step_8'],
      },
    ],
  };
  if (scenario === 'schedule') {
    const meeting = { name: 'Lịch họp hằng ngày', request: 'Gửi lịch họp hôm nay lên Slack #ati-test' };
    // Select by this conversation's last request, not a global counter shared by users.
    mockProvider.generatePlan = async input => {
      const text = input.conversationHistory.filter(message => message.role === 'user').at(-1)?.content ?? '';
      if (text.includes('(Lượt chạy theo lịch')) return JSON.stringify(calendarPlan);
      if (text.startsWith('Đổi sang')) return JSON.stringify({ kind: 'schedule', action: 'update', ...meeting,
        recurrence: { type: 'weekly', time: '08:30', days: [1, 2, 3, 4, 5] }, summary: 'Đổi sang 8 giờ 30, từ thứ Hai đến thứ Sáu.' });
      if (text.startsWith('Tạm dừng')) return JSON.stringify({ kind: 'schedule', action: 'pause', summary: 'Tạm dừng lịch họp hằng ngày.' });
      if (text.startsWith('Chạy tiếp')) return JSON.stringify({ kind: 'schedule', action: 'resume', summary: 'Chạy tiếp lịch họp hằng ngày.' });
      if (text.startsWith('Hủy lịch')) return JSON.stringify({ kind: 'schedule', action: 'cancel', summary: 'Hủy lịch họp hằng ngày.' });
      if (/github/i.test(text) && /trello/i.test(text)) {
        const isTelegram = /telegram/i.test(text);
        return JSON.stringify({
          kind: 'schedule',
          action: 'create',
          name: isTelegram ? 'Rollback Drill V1' : 'Native Multi Slack',
          request: text,
          recurrence: { type: 'daily', time: '08:00' },
          summary: isTelegram
            ? 'Mỗi sáng 8 giờ, gửi bản tin GitHub và Trello qua Telegram.'
            : 'Mỗi sáng 8 giờ, gửi bản tin GitHub và Trello lên Slack #general.',
        });
      }
      if (/trello/i.test(text)) return JSON.stringify({
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin Trello sáng',
        request: 'Gửi bản tin Trello bảng Sprint Board lên Slack #general',
        recurrence: { type: 'daily', time: '08:00' },
        summary: 'Mỗi sáng 8 giờ, gửi bản tin Trello bảng Sprint Board lên Slack #general.',
      });
      if (/github|bản tin/i.test(text)) return JSON.stringify({
        kind: 'schedule',
        action: 'create',
        name: 'Bản tin GitHub sáng',
        request: 'Gửi bản tin GitHub repo owner/repo lên Slack #general',
        recurrence: { type: 'daily', time: '08:00' },
        summary: 'Mỗi sáng 8 giờ, gửi bản tin GitHub repo owner/repo lên Slack #general.',
      });
      return JSON.stringify({ kind: 'schedule', action: 'create', ...meeting, recurrence: { type: 'daily', time: '08:00' },
        summary: 'Mỗi sáng 8 giờ, gửi lịch họp hôm nay lên Slack #ati-test.' });
    };
    return mockProvider;
  }
  mockProvider.setPlanResponses([
    scenario === 'nine_service'
      ? nineServicePlan
      : scenario === 'five_service'
        ? fiveServicePlan
        : scenario === 'four_service'
          ? fourServicePlan
          : scenario === 'jira_slack'
            ? jiraPlan
            : scenario === 'telegram_slack'
              ? telegramPlan
              : scenario === 'notion_slack'
                ? notionPlan
                : scenario === 'calendar_slack'
                  ? calendarPlan
                  : scenario === 'sheets_slack'
                    ? sheetsPlan
                    : scenario === 'three_service'
                      ? threeServicePlan
                      : sandboxPlan,
  ]);
  return mockProvider;
}

export function createBackupSandboxProvider() {
  const backupMockProvider = new MockLLMProvider();
  backupMockProvider.setPlanResponses([
    {
      kind: 'plan',
      thinking: 'Hệ thống phân tích yêu cầu tạo task trên Trello và gửi thông báo qua Slack channel.',
      summary: 'Tạo thẻ Trello sửa CSS, gán Minh và thông báo Slack #general',
      steps: [
        {
          id: 'step_1',
          tool: 'trello.create_card',
          description: 'Tạo thẻ trên board Frontend',
          args: { listId: 'list_todo', title: 'Sửa lỗi CSS responsive' },
          dependsOn: [],
        },
        {
          id: 'step_2',
          tool: 'trello.add_member',
          description: 'Gán người phụ trách Minh Dev',
          args: { cardId: { $ref: 'step_1.output.id' }, memberId: 'member_minh' },
          dependsOn: ['step_1'],
        },
        {
          id: 'step_3',
          tool: 'slack.send_message',
          description: 'Gửi thông báo kênh Slack #general',
          args: { channel: '#general', text: { $template: 'Đã tạo thẻ mới: ${step_1.output.url}' } },
          dependsOn: ['step_1'],
        },
      ],
      warnings: [],
    },
  ]);
  return backupMockProvider;
}
