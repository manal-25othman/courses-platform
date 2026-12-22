import { createHash, randomUUID } from 'node:crypto';
import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService, type JwtSignOptions } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { User } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AUDIT_ACTIONS, AuditService } from '../audit/audit.service';
import { AccessTokenPayload, RefreshTokenPayload, TokenPair } from './auth.types';

/**
 * Issues, rotates and revokes tokens.
 *
 * Tokens rather than server-side sessions, because the same mechanism has to
 * serve the website and a future mobile app without being rebuilt (SRS 43).
 */
@Injectable()
export class TokenService {
  constructor(
    private readonly jwt: JwtService,
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
  ) {}

  /**
   * How long a token that has just been replaced is still forgiven.
   *
   * Rotation consumes the token presented, and presenting a consumed one
   * normally means it was stolen, so the whole family is revoked. But a
   * browser with two tabs open produces exactly that by accident: both tabs
   * find the access token expired in the same second, both send the refresh
   * cookie they were holding, one rotation lands first and the other arrives
   * with a token that was live when it was sent. Revoking the family there
   * signs the teacher out mid-lesson for no reason, which is what she
   * reported happening all day.
   *
   * So a replacement that is seconds old is treated as the race it almost
   * certainly is — but only while another token of the same family is still
   * live, which is true of a race and not of a token dug out of an old
   * machine weeks later. A minute is far longer than any such race and far
   * shorter than any session.
   */
  private readonly reuseGraceMs = 60_000;

  /**
   * How long the browser should keep the session cookies.
   *
   * The same life as the refresh token: a cookie given no lifetime at all is
   * a session cookie, which a browser drops when it closes and a tablet drops
   * when the system reclaims the tab — so the girl or her teacher is asked to
   * sign in again while the server still holds a session good for weeks.
   */
  get cookieLifeMs(): number {
    return this.refreshTtlDays * 24 * 60 * 60 * 1000;
  }

  /** Refresh tokens are stored hashed, so a database leak yields no sessions. */
  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Lifetimes come from the environment so they can be tuned per deployment.
   *
   * The cast is needed because the signing library types this as a template
   * literal (for example `15m`), which a value read from the environment
   * cannot be proven to match at compile time. It is validated at runtime by
   * the library when a token is signed.
   */
  private get accessTtl(): JwtSignOptions['expiresIn'] {
    return (this.config.get<string>('ACCESS_TOKEN_TTL') ??
      '15m') as JwtSignOptions['expiresIn'];
  }

  private get refreshTtlDays(): number {
    const configured = Number(this.config.get<string>('REFRESH_TOKEN_TTL_DAYS') ?? '30');
    return Number.isFinite(configured) && configured > 0 ? configured : 30;
  }

  /** Starts a new token family. Called on login. */
  async issuePair(user: User, deviceLabel?: string): Promise<TokenPair> {
    return this.mint(user, randomUUID(), deviceLabel);
  }

  private async mint(user: User, familyId: string, deviceLabel?: string): Promise<TokenPair> {
    const accessPayload: AccessTokenPayload = {
      sub: user.id,
      role: user.role,
      schoolId: user.schoolId,
      mustChangePassword: user.mustChangePassword,
    };

    const accessToken = await this.jwt.signAsync(accessPayload, { expiresIn: this.accessTtl });

    const jti = randomUUID();
    const refreshPayload: RefreshTokenPayload = { sub: user.id, familyId, jti };
    const refreshToken = await this.jwt.signAsync(refreshPayload, {
      expiresIn: `${this.refreshTtlDays}d` as JwtSignOptions['expiresIn'],
    });

    const expiresAt = new Date(Date.now() + this.refreshTtlDays * 24 * 60 * 60 * 1000);

    await this.prisma.refreshToken.create({
      data: {
        userId: user.id,
        familyId,
        tokenHash: this.hashToken(refreshToken),
        expiresAt,
        deviceLabel: deviceLabel ?? null,
      },
    });

    return { accessToken, refreshToken };
  }

  /**
   * Exchanges a refresh token for a new pair.
   *
   * A token that has already been used, or one that was revoked, means the
   * token was probably stolen — so the whole family is revoked and the caller
   * is rejected, rather than quietly issuing a fresh session.
   */
  async rotate(presentedToken: string): Promise<{ pair: TokenPair; user: User }> {
    let payload: RefreshTokenPayload;

    try {
      payload = await this.jwt.verifyAsync<RefreshTokenPayload>(presentedToken);
    } catch {
      throw new UnauthorizedException('Invalid session.');
    }

    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashToken(presentedToken) },
    });

    if (!stored) {
      // Signed correctly but unknown to us: already rotated away long enough
      // ago that its row is gone, or forged.
      await this.revokeFamily(payload.familyId);
      await this.recordReuse(payload.sub, payload.familyId, false);
      throw new UnauthorizedException('Invalid session.');
    }

    if (stored.expiresAt <= new Date()) {
      await this.revokeFamily(stored.familyId);
      throw new UnauthorizedException('Session expired. Please sign in again.');
    }

    if (stored.revokedAt !== null) {
      const racing =
        Date.now() - stored.revokedAt.getTime() <= this.reuseGraceMs &&
        (await this.familyIsLive(stored.familyId));

      if (!racing) {
        await this.revokeFamily(stored.familyId);
        await this.recordReuse(stored.userId, stored.familyId, false);
        throw new UnauthorizedException('Session expired. Please sign in again.');
      }

      // Two tabs renewing at once. The family stands and this caller gets a
      // pair of its own, so neither tab is thrown out. Recorded either way:
      // this used to end sessions with nothing written down anywhere.
      await this.recordReuse(stored.userId, stored.familyId, true);
    }

    // Through the same function the other account lookups use, and for the
    // same reason: `users` is under row-level policies, and renewing a session
    // happens before any school is established, so there is no scope to read
    // it under. Read directly, the row comes back empty however valid the
    // token is — and the branch below reads an empty result as a stolen token,
    // revokes the whole family, and signs the girl out fifteen minutes into
    // her lesson. It only shows up where the policies are actually enforced,
    // which is production and not a test run as the owner.
    const user = await this.prisma.findUserForAuthentication(stored.userId);

    if (!user || user.deletedAt !== null || user.status !== 'ACTIVE') {
      await this.revokeFamily(stored.familyId);
      throw new UnauthorizedException('Invalid session.');
    }

    // Renewing is where a closed school stops a session that was already
    // running. The family is revoked as well, so the refusal is permanent
    // rather than something to retry until the school is reopened.
    if (!(await this.prisma.schoolIsActive(user.schoolId))) {
      await this.revokeFamily(stored.familyId);
      throw new UnauthorizedException('Invalid session.');
    }

    // Consume the presented token before issuing its replacement.
    await this.prisma.refreshToken.update({
      where: { id: stored.id },
      data: { revokedAt: new Date() },
    });

    const pair = await this.mint(user, stored.familyId, stored.deviceLabel ?? undefined);
    return { pair, user };
  }

  /** Whether any token of this family is still usable. */
  private async familyIsLive(familyId: string): Promise<boolean> {
    const live = await this.prisma.refreshToken.findFirst({
      where: { familyId, revokedAt: null, expiresAt: { gt: new Date() } },
      select: { id: true },
    });

    return live !== null;
  }

  /**
   * Writes down that a consumed token came back.
   *
   * The action has existed since the audit log was written and was never
   * recorded anywhere, so the one event that silently ends a session left no
   * trace at all. `graced` separates the two tabs racing from the case worth
   * worrying about.
   */
  private async recordReuse(userId: string | null, familyId: string, graced: boolean): Promise<void> {
    // The school is read through the same function the other lookups use,
    // because `users` is under row-level policies and there is no scope to
    // read it under while a session is being renewed. A school-less entry is
    // written rather than none at all when the account cannot be read.
    const user = userId ? await this.prisma.findUserForAuthentication(userId) : null;

    await this.audit.record({
      action: AUDIT_ACTIONS.TOKEN_REUSE_DETECTED,
      schoolId: user?.schoolId ?? null,
      actorUserId: userId,
      metadata: { familyId, graced },
    });
  }

  /** Ends one session. Used by logout. */
  async revokeByToken(presentedToken: string): Promise<void> {
    const stored = await this.prisma.refreshToken.findUnique({
      where: { tokenHash: this.hashToken(presentedToken) },
    });

    if (stored) {
      await this.revokeFamily(stored.familyId);
    }
  }

  /** Ends every session in a chain. */
  async revokeFamily(familyId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { familyId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }

  /** Ends every session a user has, on every device. */
  async revokeAllForUser(userId: string): Promise<void> {
    await this.prisma.refreshToken.updateMany({
      where: { userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  }
}
