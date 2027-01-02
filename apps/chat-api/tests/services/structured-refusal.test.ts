import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { JIRA_WRITE_SCOPE_REQUIRED } from '@wap/tool-schemas';
import { ChatService } from '../../src/services/chat-service.js';
import { JiraBindingError } from '../../src/services/jira/jira-plan-binding.js';
import { createMemoryConversationRepositories } from '../../src/db/repositories/memory-conversations.js';

it.each([true, false])('persists and emits structured refusal while keeping text and correlation (router=%s)', async routed => {
  const { convRepo, msgRepo } = createMemoryConversationRepositories();
  const conversation = await convRepo.createConversation('user');
  const events = new EventEmitter();
  const refusal = {
    kind: 'refusal', reason: 'Notion, Trello chưa được kết nối hoặc chưa được cấp quyền.',
    suggestion: 'Hãy kết nối dịch vụ.',
    ...(routed ? {
      unavailableServices: [{ id: 'notion', name: 'Notion' }, { id: 'trello', name: 'Trello' }],
      refusalCause: 'service_unavailable' as const,
    } : {}),
  };
  const service = new ChatService({ msgRepo: msgRepo as any,
    planner: { processMessage: async () => refusal } as any,
    eventEmitter: { emit: (name, payload) => { events.emit(name, payload); } },
  });
  const emitted = new Promise<any>(resolve => events.once('refusal', resolve));
  const accepted = await service.handleUserMessage({ conversationId: conversation.id, userId: 'user', content: 'Tạo trang Notion và issue Trello', requestId: 'client-request' });
  const payload = await emitted;
  const message = (await msgRepo.listMessages(conversation.id)).find(row => row.metadata?.type === 'refusal')!;
  expect(message.content).toBe('Từ chối yêu cầu: Notion, Trello chưa được kết nối hoặc chưa được cấp quyền.\nGợi ý: Hãy kết nối dịch vụ.');
  const fields = { reason: 'Notion, Trello chưa được kết nối hoặc chưa được cấp quyền.', suggestion: 'Hãy kết nối dịch vụ.', replyToMessageId: accepted.messageId, requestId: 'client-request' };
  expect(message.metadata).toMatchObject({ type: 'refusal', ...fields });
  expect(payload).toMatchObject({ conversationId: conversation.id, ...fields });
  for (const value of [message.metadata, payload]) {
    if (routed) {
      expect(value.unavailableServices).toEqual([{ id: 'notion', name: 'Notion' }, { id: 'trello', name: 'Trello' }]);
      expect(value.refusalCause).toBe('service_unavailable');
    } else {
      expect(Object.hasOwn(value, 'unavailableServices')).toBe(false);
      expect(Object.hasOwn(value, 'refusalCause')).toBe(false);
    }
  }
});

describe('R7-01: structured refusalCause and blockedResource classification across services', () => {
  it('classifies Sheets read-only & out-of-scope, Calendar, Telegram, Notion, and Jira refusals distinctly and forwards them over SSE + DB metadata', async () => {
    const { convRepo, msgRepo } = createMemoryConversationRepositories();
    const conv = await convRepo.createConversation('u1');
    const emitted: Array<{ event: string; payload: any }> = [];

    const noopPlanner = { processMessage: async () => ({ kind: 'refusal', reason: 'unused' }) } as any;
    const noopEmitter = { emit: () => {} };

    const service = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: { emit: (event, payload) => { emitted.push({ event, payload }); } },
      mysheetsConnection: async () => ({
        credentialId: 'cred-ms',
        email: 'u1@gmail.test',
        allowedSpreadsheets: ['sheet-ro'],
        selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng chỉ xem', canEdit: false }],
      }),
      mycalendarConnection: async () => ({
        credentialId: 'cred-mc',
        email: 'u1@gmail.test',
        allowedCalendars: ['primary'],
      }),
      telegramConnection: async () => ({
        status: 'connected',
        selectedChats: [{ chatId: '111', title: 'Chat cá nhân', type: 'private' }],
        connection: { credentialId: 'cred-tg', telegramUserId: '111', username: 'u1tg', chatIds: ['111'] },
      }),
      notionConnection: async () => ({
        status: 'connected',
        selectedDatabases: [{ id: '11111111-1111-1111-1111-111111111111', title: 'Public DB' }],
        connection: {
          credentialId: 'cred-nt',
          workspaceId: 'ws-nt',
          workspaceName: 'Personal Notion',
          botId: 'bot-1',
          identityVersion: 1,
          databaseIds: ['11111111-1111-1111-1111-111111111111'],
        },
      }),
      githubConnection: async () => ({ status: 'unavailable' }),
    });

    const bind = (svc: ChatService, plan: any) =>
      (svc as any).bindConnections(plan, 'u1', undefined, undefined, undefined, 'default', undefined, undefined, undefined, conv.id);

    // 1. Sheets read-only -> resource_permission + read_only
    const sheetsRo = await bind(service, {
      kind: 'plan',
      thinking: 'append',
      summary: 'Thêm dòng',
      steps: [{ id: 's1', tool: 'mysheets.append_rows', description: 'Thêm dòng', args: { spreadsheetId: 'sheet-ro', range: 'Sheet1!A:B', values: [['x']] }, dependsOn: [] }],
    });
    expect(sheetsRo).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-ro', issue: 'read_only' },
      unavailableServices: [{ id: 'mysheets', name: 'Google Sheets của bạn' }],
    });

    // 2. Sheets out-of-scope -> resource_permission + out_of_scope
    const sheetsOos = await bind(service, {
      kind: 'plan',
      thinking: 'read',
      summary: 'Đọc bảng tính',
      steps: [{ id: 's1', tool: 'mysheets.read_range', description: 'Đọc', args: { spreadsheetId: 'sheet-foreign', range: 'A1:B2' }, dependsOn: [] }],
    });
    expect(sheetsOos).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-foreign', issue: 'out_of_scope', requiredAccess: 'read' },
    });

    const mixedSheets = await bind(service, {
      kind: 'plan',
      thinking: 'read then append',
      summary: 'Đọc rồi thêm dòng',
      steps: [
        { id: 's1', tool: 'mysheets.read_range', description: 'Đọc', args: { spreadsheetId: 'sheet-foreign', range: 'A1:B2' }, dependsOn: [] },
        { id: 's2', tool: 'mysheets.append_rows', description: 'Ghi', args: { spreadsheetId: 'sheet-foreign', sheet: 'Sheet1', rows: [['x']] }, dependsOn: ['s1'] },
      ],
    });
    expect(mixedSheets.blockedResource).toEqual({
      serviceId: 'mysheets', resourceId: 'sheet-foreign', issue: 'out_of_scope', requiredAccess: 'write',
    });

    // 3. Calendar out-of-scope -> resource_permission + out_of_scope
    const calOos = await bind(service, {
      kind: 'plan',
      thinking: 'create event',
      summary: 'Tạo lịch',
      steps: [{ id: 's1', tool: 'mycalendar.create_event', description: 'Tạo', args: { calendarId: 'cal-team', summary: 'Họp' }, dependsOn: [] }],
    });
    expect(calOos).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'mycalendar', resourceId: 'cal-team', issue: 'out_of_scope' },
    });

    // 4. Telegram out-of-scope -> resource_permission + out_of_scope
    const tgOos = await bind(service, {
      kind: 'plan',
      thinking: 'send tg',
      summary: 'Gửi Telegram',
      steps: [{ id: 's1', tool: 'telegram.send_message', description: 'Gửi', args: { chatId: '-100999', text: 'hi' }, dependsOn: [] }],
    });
    expect(tgOos).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'telegram', resourceId: '-100999', issue: 'out_of_scope' },
    });

    // 5. Notion out-of-scope -> resource_permission + out_of_scope
    const ntOos = await bind(service, {
      kind: 'plan',
      thinking: 'create page',
      summary: 'Tạo trang Notion',
      steps: [{ id: 's1', tool: 'notion.create_page', description: 'Tạo', args: { databaseId: '22222222-2222-2222-2222-222222222222', title: 'Note' }, dependsOn: [] }],
    });
    expect(ntOos).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'notion', resourceId: '22222222-2222-2222-2222-222222222222', issue: 'out_of_scope' },
    });

    // 6. GitHub transient unavailable -> service_unavailable (no blockedResource)
    const ghTemp = await bind(service, {
      kind: 'plan',
      thinking: 'issue',
      summary: 'Tạo issue',
      steps: [{ id: 's1', tool: 'github.create_issue', description: 'Tạo', args: { repo: 'nhom/ati', title: 'Bug' }, dependsOn: [] }],
    });
    expect(ghTemp).toMatchObject({
      kind: 'refusal',
      refusalCause: 'service_unavailable',
      unavailableServices: [{ id: 'github', name: 'GitHub' }],
    });
    expect(ghTemp.blockedResource).toBeUndefined();

    // 7. End-to-end handleUserMessage emits & persists refusalCause + blockedResource via refusalOf
    const e2eEvents = new EventEmitter();
    const e2eEmitted = new Promise<any>((resolve) => e2eEvents.once('refusal', resolve));
    const e2eService = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: {
        processMessage: async () => ({
          kind: 'plan',
          thinking: 'append',
          summary: 'Thêm dòng',
          steps: [{ id: 's1', tool: 'mysheets.append_rows', description: 'Thêm dòng', args: { spreadsheetId: 'sheet-ro', range: 'Sheet1!A:B', values: [['x']] }, dependsOn: [] }],
        }),
      } as any,
      eventEmitter: { emit: (event, payload) => { e2eEvents.emit(event, payload); } },
      mysheetsConnection: async () => ({
        credentialId: 'cred-ms',
        email: 'u1@gmail.test',
        allowedSpreadsheets: ['sheet-ro'],
        selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng chỉ xem', canEdit: false }],
      }),
    });
    await e2eService.handleUserMessage({
      conversationId: conv.id,
      userId: 'u1',
      content: 'Thêm dòng vào Bảng chỉ xem',
    });
    const sseRefusalPayload = await e2eEmitted;
    expect(sseRefusalPayload).toMatchObject({
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-ro', issue: 'read_only' },
    });
    const persisted = (await msgRepo.listMessages(conv.id)).find((m) => m.metadata?.type === 'refusal');
    expect(persisted?.metadata).toMatchObject({
      type: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'mysheets', resourceId: 'sheet-ro', issue: 'read_only' },
    });

    // 8. MyJira write-scope missing -> resource_permission + missing_write_scope; project out-of-scope -> resource_permission + out_of_scope; disconnected -> service_unavailable
    const jiraWriteSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      jiraBinder: {
        bindPlan: async () => {
          throw new JiraBindingError('Chỉ có quyền đọc', JIRA_WRITE_SCOPE_REQUIRED);
        },
      } as any,
    });
    const jiraWriteRefusal = await bind(jiraWriteSvc, {
      kind: 'plan',
      thinking: 'jira',
      summary: 'Tạo Jira',
      steps: [{ id: 's1', tool: 'myjira.create_issue', description: 'Tạo', args: { siteId: 'site-1', projectKey: 'ATI', summary: 'x' }, dependsOn: [] }],
    });
    expect(jiraWriteRefusal).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'myjira', issue: 'missing_write_scope' },
    });

    const jiraProjSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      jiraBinder: {
        bindPlan: async () => {
          throw new JiraBindingError("Project 'ATI' không tồn tại hoặc chưa được chọn trong workspace.", 'PROJECT_NOT_SELECTED');
        },
      } as any,
    });
    const jiraProjRefusal = await bind(jiraProjSvc, {
      kind: 'plan',
      thinking: 'jira',
      summary: 'Tạo Jira',
      steps: [{ id: 's1', tool: 'myjira.create_issue', description: 'Tạo', args: { siteId: 'site-1', projectKey: 'ATI', summary: 'x' }, dependsOn: [] }],
    });
    expect(jiraProjRefusal).toMatchObject({
      kind: 'refusal',
      refusalCause: 'resource_permission',
      blockedResource: { serviceId: 'myjira', issue: 'out_of_scope' },
    });

    const jiraDisconnSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      jiraBinder: {
        bindPlan: async () => {
          throw new JiraBindingError('Chưa kết nối', 'ACCOUNT_DISCONNECTED');
        },
      } as any,
    });
    const jiraDisconnRefusal = await bind(jiraDisconnSvc, {
      kind: 'plan',
      thinking: 'jira',
      summary: 'Tạo Jira',
      steps: [{ id: 's1', tool: 'myjira.create_issue', description: 'Tạo', args: { siteId: 'site-1', projectKey: 'ATI', summary: 'x' }, dependsOn: [] }],
    });
    expect(jiraDisconnRefusal).toMatchObject({
      kind: 'refusal',
      refusalCause: 'service_unavailable',
    });
    expect(jiraDisconnRefusal.blockedResource).toBeUndefined();

    // 9. Policy-restricted paths: org personal-Notion returns early without tainting companion Gmail or emitting "Hãy kết nối" suggestion; legacy Jira & G2A egress-off also emit policy_restricted
    const orgConvRepo = {
      ...convRepo,
      getConversation: async () => ({ id: 'org-conv', user_id: 'u1', workspace_mode: 'organization', workspace_id: 'ws-org-1' }),
    };
    const orgNotionSvc = new ChatService({
      convRepo: orgConvRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      gmailConnection: async () => null,
      notionConnection: async () => ({ status: 'connected', connection: { credentialId: 'c', workspaceId: 'w', workspaceName: 'W', botId: 'b', identityVersion: 1, databaseIds: ['d1'] } }),
    });
    const orgNotionRefusal = await (orgNotionSvc as any).bindConnections(
      {
        kind: 'plan',
        thinking: 'org personal notion + gmail',
        summary: 'Đọc Gmail và thêm comment Notion',
        steps: [
          { id: 's1', tool: 'gmail.list_messages', description: 'Đọc Gmail', args: {}, dependsOn: [] },
          { id: 's2', tool: 'notion.add_comment', description: 'Bình luận Notion', args: { pageId: 'p1', text: 'ok' }, dependsOn: [] },
        ],
      },
      'u1',
      undefined,
      undefined,
      undefined,
      'ws-org-1',
      undefined,
      undefined,
      undefined,
      'org-conv',
    );
    expect(orgNotionRefusal).toMatchObject({
      kind: 'refusal',
      refusalCause: 'policy_restricted',
      unavailableServices: [{ id: 'notion', name: 'Notion' }],
    });
    expect(orgNotionRefusal.suggestion).not.toMatch(/Hãy kết nối dịch vụ ở mục "Của riêng bạn"/);

    const legacyJiraSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      enforceJiraG2AContainment: true,
    });
    const legacyJiraRefusal = await bind(legacyJiraSvc, {
      kind: 'plan',
      thinking: 'legacy jira',
      summary: 'Tìm Jira',
      steps: [{ id: 's1', tool: 'jira.search_issues', description: 'Tìm', args: { query: 'bug' }, dependsOn: [] }],
    });
    expect(legacyJiraRefusal).toMatchObject({
      kind: 'refusal',
      refusalCause: 'policy_restricted',
      unavailableServices: [{ id: 'myjira', name: 'Jira' }],
    });

    const egressEvents = new EventEmitter();
    const egressEmitted = new Promise<any>((resolve) => egressEvents.once('refusal', resolve));
    const jiraEgressOffSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: { emit: (event, payload) => { egressEvents.emit(event, payload); } },
      enforceJiraG2AContainment: true,
      jiraLlmEgressEnabled: false,
    });
    await jiraEgressOffSvc.handleUserMessage({
      conversationId: conv.id,
      userId: 'u1',
      content: 'Tìm issue myjira',
    });
    const egressPayload = await egressEmitted;
    expect(egressPayload).toMatchObject({
      refusalCause: 'policy_restricted',
      unavailableServices: [{ id: 'myjira', name: 'Jira' }],
    });
  });

  it('retains every required sheet when an earlier step is out of scope', async () => {
    const { convRepo, msgRepo } = createMemoryConversationRepositories();
    const conv = await convRepo.createConversation('u-ms-multi');
    let lookupCalls = 0;
    const noopPlanner = { processMessage: async () => ({ kind: 'refusal', reason: 'unused' }) } as any;
    const noopEmitter = { emit: () => {} };

    const service = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: noopPlanner,
      eventEmitter: noopEmitter,
      mysheetsConnection: async () => ({
        credentialId: 'cred-ms',
        email: 'u1@gmail.test',
        allowedSpreadsheets: ['sheet-ok', 'sheet-ro', 'sheet-ro-2'],
        selectedSpreadsheets: [
          { id: 'sheet-ok', title: 'Bảng đọc được', canEdit: true },
          { id: 'sheet-ro', title: 'Bảng chỉ xem B', canEdit: false },
          { id: 'sheet-ro-2', title: 'Bảng chỉ xem B2', canEdit: false },
        ],
        lookupSpreadsheets: async () => {
          lookupCalls += 1;
          return [];
        },
      }),
    });

    const bind = (svc: ChatService, plan: any) =>
      (svc as any).bindConnections(plan, 'u-ms-multi', undefined, undefined, undefined, 'default', undefined, undefined, undefined, conv.id);

    // 1. Earlier read_range on out-of-scope A + later append_rows on selected read-only B
    const result = await bind(service, {
      kind: 'plan',
      thinking: 'read A then append B',
      summary: 'Đọc A rồi thêm dòng vào B',
      steps: [
        { id: 's1', tool: 'mysheets.read_range', description: 'Đọc A', args: { spreadsheetId: 'sheet-foreign', range: 'A1:B2' }, dependsOn: [] },
        { id: 's2', tool: 'mysheets.append_rows', description: 'Ghi B', args: { spreadsheetId: 'sheet-ro', sheet: 'Sheet1', rows: [['x']] }, dependsOn: ['s1'] },
      ],
    });
    expect(result.kind).toBe('refusal');
    expect(result.blockedResource).toMatchObject({
      serviceId: 'mysheets',
      resourceId: 'sheet-foreign',
      issue: 'out_of_scope',
      requiredAccess: 'read',
      sheetRequirements: {
        complete: true,
        targets: [
          { resourceId: 'sheet-foreign', requiredAccess: 'read' },
          { resourceId: 'sheet-ro', requiredAccess: 'write' },
        ],
      },
    });
    expect(lookupCalls).toBe(0);

    // 2. End-to-end handleUserMessage preserves sheetRequirements on SSE and persisted DB metadata via refusalOf
    const events = new EventEmitter();
    const emitted = new Promise<any>((resolve) => events.once('refusal', resolve));
    const e2eConv = await convRepo.createConversation('u-ms-multi');
    const e2eSvc = new ChatService({
      convRepo: convRepo as any,
      msgRepo: msgRepo as any,
      planner: {
        processMessage: async () => ({
          kind: 'plan',
          thinking: 'read A then append B',
          summary: 'Đọc A rồi thêm dòng vào B',
          steps: [
            { id: 's1', tool: 'mysheets.read_range', description: 'Đọc A', args: { spreadsheetId: 'sheet-foreign', range: 'A1:B2' }, dependsOn: [] },
            { id: 's2', tool: 'mysheets.append_rows', description: 'Ghi B', args: { spreadsheetId: 'sheet-ro', sheet: 'Sheet1', rows: [['x']] }, dependsOn: ['s1'] },
          ],
        }),
      } as any,
      eventEmitter: { emit: (event, payload) => { events.emit(event, payload); } },
      mysheetsConnection: async () => ({
        credentialId: 'cred-ms',
        email: 'u1@gmail.test',
        allowedSpreadsheets: ['sheet-ro'],
        selectedSpreadsheets: [{ id: 'sheet-ro', title: 'Bảng chỉ xem B', canEdit: false }],
      }),
    });
    await e2eSvc.handleUserMessage({ conversationId: e2eConv.id, userId: 'u-ms-multi', content: 'Đọc A rồi ghi B' });
    const ssePayload = await emitted;
    const saved = (await msgRepo.listMessages(e2eConv.id)).find((m) => m.metadata?.type === 'refusal');
    for (const payload of [ssePayload, saved?.metadata]) {
      expect(payload?.blockedResource).toMatchObject({
        serviceId: 'mysheets',
        resourceId: 'sheet-foreign',
        issue: 'out_of_scope',
        requiredAccess: 'read',
        sheetRequirements: {
          complete: true,
          targets: [
            { resourceId: 'sheet-foreign', requiredAccess: 'read' },
            { resourceId: 'sheet-ro', requiredAccess: 'write' },
          ],
        },
      });
    }

    // 3. Multi-sheet read_only refusal includes permitted read sheets and later write sheets, write winning over read
    const multiRo = await bind(service, {
      kind: 'plan',
      thinking: 'read ok + read ro + append ro + append ro2',
      summary: 'Đọc rồi ghi nhiều bảng',
      steps: [
        { id: 's1', tool: 'mysheets.read_range', description: 'Đọc ok', args: { spreadsheetId: 'sheet-ok', range: 'A1:B2' }, dependsOn: [] },
        { id: 's2', tool: 'mysheets.read_range', description: 'Đọc ro', args: { spreadsheetId: 'sheet-ro', range: 'A1:B2' }, dependsOn: [] },
        { id: 's3', tool: 'mysheets.append_rows', description: 'Ghi ro', args: { spreadsheetId: 'sheet-ro', sheet: 'Sheet1', rows: [['1']] }, dependsOn: ['s1', 's2'] },
        { id: 's4', tool: 'mysheets.append_rows', description: 'Ghi ro2', args: { spreadsheetId: 'sheet-ro-2', sheet: 'Sheet1', rows: [['2']] }, dependsOn: ['s3'] },
      ],
    });
    expect(multiRo.blockedResource).toMatchObject({
      serviceId: 'mysheets',
      resourceId: 'sheet-ro',
      issue: 'read_only',
      sheetRequirements: {
        complete: true,
        targets: [
          { resourceId: 'sheet-ok', requiredAccess: 'read' },
          { resourceId: 'sheet-ro', requiredAccess: 'write' },
          { resourceId: 'sheet-ro-2', requiredAccess: 'write' },
        ],
      },
    });

    // 4. Out-of-scope paired with unresolved $ref marks incomplete and makes 0 provider lookups
    const incompleteOos = await bind(service, {
      kind: 'plan',
      thinking: 'read foreign then append ref',
      summary: 'Đọc ngoài phạm vi rồi ghi theo ref',
      steps: [
        { id: 's0', tool: 'mysheets.list_spreadsheets', description: 'Tìm bảng', args: { query: 'Báo cáo' }, dependsOn: [] },
        { id: 's1', tool: 'mysheets.read_range', description: 'Đọc A', args: { spreadsheetId: 'sheet-foreign', range: 'A1:B2' }, dependsOn: [] },
        { id: 's2', tool: 'mysheets.append_rows', description: 'Ghi ref', args: { spreadsheetId: { $ref: 's0.output.0.id' }, sheet: 'Sheet1', rows: [['x']] }, dependsOn: ['s0', 's1'] },
      ],
    });
    expect(incompleteOos.blockedResource).toMatchObject({
      serviceId: 'mysheets',
      resourceId: 'sheet-foreign',
      issue: 'out_of_scope',
      requiredAccess: 'read',
      sheetRequirements: {
        complete: false,
        targets: [{ resourceId: 'sheet-foreign', requiredAccess: 'read' }],
      },
    });
    expect(lookupCalls).toBe(0);
  });
});
