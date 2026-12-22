import { describe, expect, it, beforeEach } from 'vitest';
import { UnauthorizedException } from '@nestjs/common';
import { User, UserRole, UserStatus } from '@prisma/client';
import type { ConfigService } from '@nestjs/config';
import type { JwtService } from '@nestjs/jwt';
import { TokenService } from './token.service';
import type { PrismaService } from '../prisma/prisma.service';
import { AUDIT_ACTIONS, type AuditEntry, type AuditService } from '../audit/audit.service';

const USER: User = {
  id: 'user-1',
  schoolId: 'school-1',
  role: UserRole.STUDENT,
  username: 'sara',
  email: null,
  passwordHash: 'stored-hash',
  mustChangePassword: false,
  status: UserStatus.ACTIVE,
  deletedAt: null,
  lastLoginAt: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} as User;

/** The row a valid, unused refresh token has. */
function liveRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'row-1',
    userId: USER.id,
    familyId: 'family-1',
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60_000),
    deviceLabel: null,
    ...overrides,
  };
}

/**
 * A service over one presented token.
 *
 * `found` is the row the presented token hashes to, or null for a token the
 * database has never seen. `sibling` is whether any other token of the same
 * family is still live, which is what separates two tabs racing from a token
 * returning long after its session ended.
 */
function serviceOver({
  found = liveRow() as ReturnType<typeof liveRow> | null,
  sibling = null as ReturnType<typeof liveRow> | null,
  user = USER as User | null,
  schoolActive = true,
  refreshTtlDays,
}: {
  found?: ReturnType<typeof liveRow> | null;
  sibling?: ReturnType<typeof liveRow> | null;
  user?: User | null;
  schoolActive?: boolean;
  refreshTtlDays?: string;
} = {}) {
  const revokedFamilies: string[] = [];
  const recorded: AuditEntry[] = [];

  const jwt = {
    verifyAsync: async () => ({ sub: USER.id, familyId: 'family-1', jti: 'jti-1' }),
    signAsync: async () => 'signed',
  } as unknown as JwtService;

  const config = {
    get: (key: string) => (key === 'REFRESH_TOKEN_TTL_DAYS' ? refreshTtlDays : undefined),
  } as unknown as ConfigService;

  const prisma = {
    refreshToken: {
      findUnique: async () => found,
      findFirst: async () => sibling,
      update: async () => ({}),
      updateMany: async ({ where }: { where: { familyId?: string } }) => {
        if (where.familyId) revokedFamilies.push(where.familyId);
        return { count: 1 };
      },
      create: async () => ({}),
    },
    findUserForAuthentication: async () => user,
    schoolIsActive: async () => schoolActive,

    // The policy-bound client stands in for what production enforces. A
    // renewal happens before any school is established, so `users` read this
    // way answers with nothing however valid the token is — and the code
    // that reads nothing treats it as a stolen token and ends the session.
    // Reaching for it here is the bug, so the fake refuses rather than
    // returning null and letting the test pass for the wrong reason.
    user: {
      findUnique: () => {
        throw new Error(
          'rotate() read `users` through the policy-bound client. Under row-level ' +
            'security that returns nothing, and every session is revoked fifteen ' +
            'minutes in. Use prisma.findUserForAuthentication instead.',
        );
      },
    },
  } as unknown as PrismaService;

  const audit = {
    record: async (entry: AuditEntry) => {
      recorded.push(entry);
    },
  } as unknown as AuditService;

  return {
    service: new TokenService(jwt, config, prisma, audit),
    revokedFamilies,
    recorded,
  };
}

describe('TokenService.rotate', () => {
  let revokedFamilies: string[];
  let service: TokenService;

  beforeEach(() => {
    const built = serviceOver();
    service = built.service;
    revokedFamilies = built.revokedFamilies;
  });

  it('renews a valid session without touching the policy-bound client', async () => {
    const { pair, user } = await service.rotate('a-refresh-token');

    expect(user.id).toBe(USER.id);
    expect(pair.accessToken).toBe('signed');
    expect(revokedFamilies).toEqual([]);
  });

  it('still ends the family when the account is no longer active', async () => {
    const suspended = serviceOver({ user: { ...USER, status: UserStatus.DISABLED } as User });

    await expect(suspended.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(suspended.revokedFamilies).toEqual(['family-1']);
  });

  it('ends the family when the school has been closed', async () => {
    const closed = serviceOver({ schoolActive: false });

    await expect(closed.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(closed.revokedFamilies).toEqual(['family-1']);
  });
});

/**
 * Two tabs renewing at once (teacher, 2026-12-22).
 *
 * Rotation consumes the token presented. A browser with two tabs open sends
 * the same refresh cookie from both when the access token expires, and the
 * second one arrives after the first has already been consumed. Treating that
 * as theft revoked the whole family and signed the teacher out mid-lesson,
 * over and over, with nothing written down anywhere.
 */
describe('TokenService.rotate when a replaced token comes back', () => {
  it('renews instead of ending the session, when the replacement is seconds old', async () => {
    const racing = serviceOver({
      found: liveRow({ revokedAt: new Date(Date.now() - 2_000) }),
      sibling: liveRow({ id: 'row-2' }),
    });

    const { pair, user } = await racing.service.rotate('a-refresh-token');

    expect(pair.accessToken).toBe('signed');
    expect(user.id).toBe(USER.id);
    expect(racing.revokedFamilies).toEqual([]);
  });

  it('writes down that it happened, and that it was forgiven', async () => {
    const racing = serviceOver({
      found: liveRow({ revokedAt: new Date(Date.now() - 2_000) }),
      sibling: liveRow({ id: 'row-2' }),
    });

    await racing.service.rotate('a-refresh-token');

    expect(racing.recorded).toHaveLength(1);
    expect(racing.recorded[0].action).toBe(AUDIT_ACTIONS.TOKEN_REUSE_DETECTED);
    expect(racing.recorded[0].schoolId).toBe(USER.schoolId);
    expect(racing.recorded[0].metadata).toMatchObject({ familyId: 'family-1', graced: true });
  });

  it('ends the family when the token was replaced long ago', async () => {
    const stale = serviceOver({
      found: liveRow({ revokedAt: new Date(Date.now() - 10 * 60_000) }),
      sibling: liveRow({ id: 'row-2' }),
    });

    await expect(stale.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(stale.revokedFamilies).toEqual(['family-1']);
    expect(stale.recorded[0].metadata).toMatchObject({ graced: false });
  });

  it('ends the family when nothing of it is live any more', async () => {
    // A signed-out session, or one already revoked: a token coming back then
    // is not two tabs racing, however recent the replacement.
    const finished = serviceOver({
      found: liveRow({ revokedAt: new Date(Date.now() - 2_000) }),
      sibling: null,
    });

    await expect(finished.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(finished.revokedFamilies).toEqual(['family-1']);
  });

  it('ends the family for a token the database has never seen', async () => {
    const forged = serviceOver({ found: null });

    await expect(forged.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(forged.revokedFamilies).toEqual(['family-1']);
    expect(forged.recorded[0].action).toBe(AUDIT_ACTIONS.TOKEN_REUSE_DETECTED);
    expect(forged.recorded[0].metadata).toMatchObject({ graced: false });
  });

  it('ends the family when the token itself has expired', async () => {
    const expired = serviceOver({
      found: liveRow({ expiresAt: new Date(Date.now() - 1_000) }),
    });

    await expect(expired.service.rotate('a-refresh-token')).rejects.toThrow(UnauthorizedException);
    expect(expired.revokedFamilies).toEqual(['family-1']);
  });
});

/**
 * How long the browser is told to keep the cookies.
 *
 * Without a lifetime they are session cookies, which a browser drops when it
 * closes and a tablet drops when the system reclaims the tab — so the server
 * still holds a session good for weeks while the browser has nothing left to
 * present with it.
 */
describe('TokenService.cookieLifeMs', () => {
  it('is the refresh token\'s own life, thirty days by default', () => {
    const { service } = serviceOver();

    expect(service.cookieLifeMs).toBe(30 * 24 * 60 * 60 * 1000);
  });

  it('follows the deployment when it sets a different life', () => {
    const { service } = serviceOver({ refreshTtlDays: '7' });

    expect(service.cookieLifeMs).toBe(7 * 24 * 60 * 60 * 1000);
  });

  it('ignores a life that is not a usable number', () => {
    const { service } = serviceOver({ refreshTtlDays: 'soon' });

    expect(service.cookieLifeMs).toBe(30 * 24 * 60 * 60 * 1000);
  });
});
