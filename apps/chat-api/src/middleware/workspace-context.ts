import type { Request, Response, NextFunction } from 'express';
import type { WorkspaceRepo } from '../db/repositories/workspace-repo.js';
import type { AuthUser } from '../auth/jwt.js';

export interface WorkspaceContext {
  mode: 'legacy' | 'personal' | 'organization';
  workspaceId: string | null;
  workspaceName?: string;
  role: 'admin' | 'member';
}

export type ExternalConnectorWorkspaceContext =
  | {
      mode: 'personal';
      ownerType: 'personal';
      ownerUserId: string | null;
      workspaceId: null;
      role: 'admin';
      isOrgAdmin: false;
      isPersonalOwner: true;
      userId?: string;
    }
  | {
      mode: 'organization';
      ownerType: 'organization';
      ownerUserId: null;
      workspaceId: string;
      workspaceName?: string;
      role: 'admin' | 'member';
      isOrgAdmin: boolean;
      isPersonalOwner: false;
      userId?: string;
    };

export class ExternalConnectorWorkspaceError extends Error {
  readonly status: 400 | 403;
  readonly code: string;

  constructor(status: 400 | 403, code: string, message: string) {
    super(message);
    this.name = 'ExternalConnectorWorkspaceError';
    this.status = status;
    this.code = code;
  }
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      workspace?: WorkspaceContext;
      externalWorkspace?: ExternalConnectorWorkspaceContext;
    }
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractWorkspaceHeader(req: Request): string {
  const rawHeader = req.headers['x-workspace-id'];
  if (typeof rawHeader === 'string') return rawHeader.trim();
  if (Array.isArray(rawHeader)) return rawHeader[0]?.trim() ?? '';
  return '';
}

async function resolveOrganizationWorkspace(
  workspaceRepo: WorkspaceRepo | undefined,
  workspaceId: string,
  userId: string,
): Promise<
  | { ok: true; context: WorkspaceContext }
  | { ok: false; status: 403; code: string; message: string }
> {
  if (!workspaceRepo) {
    return {
      ok: false,
      status: 403,
      code: 'WORKSPACE_ACCESS_DENIED',
      message: 'Bạn không thuộc không gian làm việc này.',
    };
  }

  const member = await workspaceRepo.findMember(workspaceId, userId);
  if (!member) {
    return {
      ok: false,
      status: 403,
      code: 'WORKSPACE_ACCESS_DENIED',
      message: 'Bạn không thuộc không gian làm việc này.',
    };
  }

  if (member.status === 'pending') {
    return {
      ok: false,
      status: 403,
      code: 'WORKSPACE_MEMBER_PENDING',
      message: 'Yêu cầu tham gia tổ chức của bạn đang chờ Quản trị viên phê duyệt.',
    };
  }

  if (member.status === 'disabled') {
    return {
      ok: false,
      status: 403,
      code: 'WORKSPACE_MEMBER_DISABLED',
      message: 'Quyền truy cập của bạn trong tổ chức này đã bị khóa.',
    };
  }

  if (member.status === 'active') {
    return {
      ok: true,
      context: {
        mode: 'organization',
        workspaceId: member.workspaceId,
        workspaceName: member.workspaceName,
        role: member.role,
      },
    };
  }

  return {
    ok: false,
    status: 403,
    code: 'WORKSPACE_ACCESS_DENIED',
    message: 'Bạn không thuộc không gian làm việc này.',
  };
}

/**
 * Pure assertion ensuring the workspace context is strictly scoped ('personal' or 'organization').
 * Fails closed on missing or 'legacy' contexts; never trusts global system admin roles for org admin.
 */
export function assertExternalConnectorWorkspace(
  workspace: WorkspaceContext | undefined,
  user?: Pick<AuthUser, 'id'>,
): ExternalConnectorWorkspaceContext {
  if (!workspace || workspace.mode === 'legacy') {
    throw new ExternalConnectorWorkspaceError(
      400,
      'WORKSPACE_HEADER_REQUIRED',
      'X-Workspace-Id header is required (personal or organization UUID).',
    );
  }

  if (workspace.mode === 'personal') {
    return {
      mode: 'personal',
      ownerType: 'personal',
      ownerUserId: user?.id ?? null,
      workspaceId: null,
      role: 'admin',
      isOrgAdmin: false,
      isPersonalOwner: true,
      ...(user?.id ? { userId: user.id } : {}),
    };
  }

  if (workspace.mode === 'organization') {
    if (!workspace.workspaceId || !UUID_REGEX.test(workspace.workspaceId)) {
      throw new ExternalConnectorWorkspaceError(
        403,
        'WORKSPACE_ACCESS_DENIED',
        'Bạn không thuộc không gian làm việc này.',
      );
    }
    const orgRole: 'admin' | 'member' = workspace.role === 'admin' ? 'admin' : 'member';
    return {
      mode: 'organization',
      ownerType: 'organization',
      ownerUserId: null,
      workspaceId: workspace.workspaceId,
      ...(workspace.workspaceName ? { workspaceName: workspace.workspaceName } : {}),
      role: orgRole,
      isOrgAdmin: orgRole === 'admin',
      isPersonalOwner: false,
      ...(user?.id ? { userId: user.id } : {}),
    };
  }

  throw new ExternalConnectorWorkspaceError(
    400,
    'WORKSPACE_HEADER_REQUIRED',
    'X-Workspace-Id header is required (personal or organization UUID).',
  );
}

export function createWorkspaceContextMiddleware(workspaceRepo?: WorkspaceRepo) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user) {
      next();
      return;
    }

    const header = extractWorkspaceHeader(req);

    // Case 1: No header sent -> legacy mode (backward-compatible for existing tests and default sessions)
    if (!header) {
      req.workspace = {
        mode: 'legacy',
        workspaceId: null,
        role: req.user.role === 'admin' ? 'admin' : 'member',
      };
      next();
      return;
    }

    // Case 2: 'personal' -> personal mode
    if (header === 'personal') {
      req.workspace = {
        mode: 'personal',
        workspaceId: null,
        role: 'admin',
      };
      next();
      return;
    }

    // Case 3: other string -> organization mode
    if (!UUID_REGEX.test(header)) {
      res.status(400).json({
        error: 'INVALID_WORKSPACE_ID',
        message: 'Mã không gian làm việc không hợp lệ.',
      });
      return;
    }

    try {
      const resolution = await resolveOrganizationWorkspace(workspaceRepo, header, req.user.id);
      if (!resolution.ok) {
        res.status(resolution.status).json({
          error: resolution.code,
          message: resolution.message,
        });
        return;
      }
      req.workspace = resolution.context;
      next();
    } catch (err) {
      next(err);
    }
  };
}

/**
 * Fail-closed Express middleware for external connector routes.
 * Rejects unauthenticated requests (401), missing/legacy workspace headers (400),
 * and re-verifies active organization membership when workspaceRepo is provided (403).
 */
export function requireExternalConnectorWorkspace(workspaceRepo?: WorkspaceRepo) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (!req.user || !req.user.id) {
      res.status(401).json({
        code: 'AUTH_REQUIRED',
        error: 'AUTH_REQUIRED',
        message: 'Authentication required.',
      });
      return;
    }

    if (req.user.status !== undefined && req.user.status !== 'active') {
      res.status(403).json({
        code: 'ACCOUNT_INACTIVE',
        error: 'ACCOUNT_INACTIVE',
        message: 'User account is not active.',
      });
      return;
    }

    const header = extractWorkspaceHeader(req);

    try {
      let effectiveWorkspace: WorkspaceContext | undefined = req.workspace;

      if (!effectiveWorkspace) {
        if (!header) {
          throw new ExternalConnectorWorkspaceError(
            400,
            'WORKSPACE_HEADER_REQUIRED',
            'X-Workspace-Id header is required (personal or organization UUID).',
          );
        }
        if (header === 'personal') {
          effectiveWorkspace = { mode: 'personal', workspaceId: null, role: 'admin' };
        } else {
          if (!UUID_REGEX.test(header)) {
            throw new ExternalConnectorWorkspaceError(
              400,
              'INVALID_WORKSPACE_ID',
              'Mã không gian làm việc không hợp lệ.',
            );
          }
          const resolution = await resolveOrganizationWorkspace(workspaceRepo, header, req.user.id);
          if (!resolution.ok) {
            throw new ExternalConnectorWorkspaceError(
              resolution.status,
              resolution.code,
              resolution.message,
            );
          }
          effectiveWorkspace = resolution.context;
        }
      } else if (effectiveWorkspace.mode === 'personal') {
        if (header && header !== 'personal') {
          throw new ExternalConnectorWorkspaceError(
            403,
            'WORKSPACE_ACCESS_DENIED',
            'Bạn không thuộc không gian làm việc này.',
          );
        }
      } else if (effectiveWorkspace.mode === 'organization') {
        if (!effectiveWorkspace.workspaceId || !UUID_REGEX.test(effectiveWorkspace.workspaceId)) {
          throw new ExternalConnectorWorkspaceError(
            403,
            'WORKSPACE_ACCESS_DENIED',
            'Bạn không thuộc không gian làm việc này.',
          );
        }
        if (header && header !== effectiveWorkspace.workspaceId) {
          throw new ExternalConnectorWorkspaceError(
            403,
            'WORKSPACE_ACCESS_DENIED',
            'Bạn không thuộc không gian làm việc này.',
          );
        }
        if (workspaceRepo) {
          const resolution = await resolveOrganizationWorkspace(
            workspaceRepo,
            effectiveWorkspace.workspaceId,
            req.user.id,
          );
          if (!resolution.ok) {
            throw new ExternalConnectorWorkspaceError(
              resolution.status,
              resolution.code,
              resolution.message,
            );
          }
          effectiveWorkspace = resolution.context;
        }
      }

      const resolved = assertExternalConnectorWorkspace(effectiveWorkspace, req.user);
      req.workspace = effectiveWorkspace;
      req.externalWorkspace = resolved;
      next();
    } catch (err) {
      if (err instanceof ExternalConnectorWorkspaceError) {
        res.status(err.status).json({
          code: err.code,
          error: err.code,
          message: err.message,
        });
        return;
      }
      next(err);
    }
  };
}
