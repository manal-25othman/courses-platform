import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UseGuards } from '@nestjs/common';
import { AuthThrottleGuard } from './guards/auth-throttle.guard';
import type { Request, Response } from 'express';
import { UserRole } from '@prisma/client';
import { AuditService, AUDIT_ACTIONS } from '../audit/audit.service';
import { AuthService, AuthenticatedUserView } from './auth.service';
import { TokenService } from './token.service';
import { TokenPair, CurrentUser as CurrentUserType } from './auth.types';
import { LoginDto } from './dto/login.dto';
import { RefreshDto } from './dto/refresh.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { ForgotPasswordDto, ResetPasswordDto } from './dto/recovery.dto';
import { RecoveryService } from './recovery.service';
import { Public } from './decorators/public.decorator';
import { Roles } from './decorators/roles.decorator';
import { CurrentUser } from './decorators/current-user.decorator';

const ACCESS_COOKIE = 'access_token';
const REFRESH_COOKIE = 'refresh_token';

@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly tokens: TokenService,
    private readonly audit: AuditService,
    private readonly config: ConfigService,
    private readonly recovery: RecoveryService,
  ) {}

  /**
   * Tokens go back two ways on purpose: in httpOnly cookies, which the website
   * uses and JavaScript cannot read, and in the response body, which a future
   * mobile app needs because it has no cookie jar (SRS 43, ARCHITECTURE 8.2).
   */
  private setCookies(response: Response, pair: TokenPair): void {
    const secure = this.config.get<string>('NODE_ENV') === 'production';
    /*
      The lifetime matters as much as the flags.

      Written without one, these are session cookies: the browser keeps them
      only until it closes, and a tablet drops them as soon as the system
      reclaims the tab. The server would still honour the session for weeks,
      but the browser has nothing left to present, so the teacher is asked to
      sign in again — repeatedly, through a day of opening and closing the
      site, which is what she reported.

      Both carry the refresh token's own life. The access token inside still
      expires in minutes and is renewed on its own clock; what this changes is
      only how long the browser is willing to hold the envelope.
    */
    const base = {
      httpOnly: true,
      secure,
      sameSite: 'lax' as const,
      path: '/',
      maxAge: this.tokens.cookieLifeMs,
    };

    response.cookie(ACCESS_COOKIE, pair.accessToken, base);
    response.cookie(REFRESH_COOKIE, pair.refreshToken, base);
  }

  private clearCookies(response: Response): void {
    response.clearCookie(ACCESS_COOKIE, { path: '/' });
    response.clearCookie(REFRESH_COOKIE, { path: '/' });
  }

  private readRefreshToken(request: Request, dto: RefreshDto): string | null {
    const cookies = (request as Request & { cookies?: Record<string, string> }).cookies;
    return cookies?.[REFRESH_COOKIE] ?? dto.refreshToken ?? null;
  }

  @Public()
  @UseGuards(AuthThrottleGuard)
  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(
    @Body() dto: LoginDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<{ user: AuthenticatedUserView } & TokenPair> {
    const deviceLabel = request.headers['user-agent']?.slice(0, 200);
    const { pair, user } = await this.auth.login(dto, deviceLabel);

    this.setCookies(response, pair);

    return { user: await this.auth.describe(user.id), ...pair };
  }

  @Public()
  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  async refresh(
    @Body() dto: RefreshDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<TokenPair> {
    const presented = this.readRefreshToken(request, dto);

    if (!presented) {
      this.clearCookies(response);
      throw new UnauthorizedException('Sign in to continue.');
    }

    const { pair, user } = await this.tokens.rotate(presented);

    this.setCookies(response, pair);
    await this.audit.record({
      action: AUDIT_ACTIONS.TOKEN_REFRESHED,
      schoolId: user.schoolId,
      actorUserId: user.id,
    });

    return pair;
  }

  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  async logout(
    @Body() dto: RefreshDto,
    @Req() request: Request,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    const presented = this.readRefreshToken(request, dto);

    if (presented) {
      await this.tokens.revokeByToken(presented);
      await this.audit.record({ action: AUDIT_ACTIONS.LOGOUT });
    }

    // Always clear, so a client with a stale cookie ends up signed out either way.
    this.clearCookies(response);
  }

  /**
   * Changes the caller's own password.
   *
   * Every role may change their own. Because all sessions end, the client has
   * to sign in again afterwards with the new password.
   */
  @UseGuards(AuthThrottleGuard)
  @Roles(UserRole.PLATFORM_ADMIN, UserRole.ADMIN, UserRole.TEACHER, UserRole.STUDENT)
  @Post('change-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async changePassword(
    @CurrentUser() user: CurrentUserType,
    @Body() dto: ChangePasswordDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.auth.changePassword(user.userId, dto);
    this.clearCookies(response);
  }

  /**
   * Asks for a reset link.
   *
   * Always answers the same way, whatever was typed. Saying "no account with
   * that address" would be a way to find out which of a school's teachers is
   * registered and, given a list of names, which children are.
   *
   * Throttled like signing in, so the same address cannot be used to send
   * somebody a stream of e-mail.
   */
  @Public()
  @UseGuards(AuthThrottleGuard)
  @Post('forgot-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async forgotPassword(@Body() dto: ForgotPasswordDto): Promise<void> {
    await this.recovery.requestReset(dto.email);
  }

  /**
   * Chooses a new password from a link.
   *
   * The cookies are cleared whatever happens: every session the account had
   * open has just been ended, so a browser holding one is holding something
   * that no longer works.
   */
  @Public()
  @UseGuards(AuthThrottleGuard)
  @Post('reset-password')
  @HttpCode(HttpStatus.NO_CONTENT)
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Res({ passthrough: true }) response: Response,
  ): Promise<void> {
    await this.recovery.completeReset(dto.token, dto.newPassword);
    this.clearCookies(response);
  }

  /** The caller's own details. Every role may ask about themselves. */
  @Roles(UserRole.PLATFORM_ADMIN, UserRole.ADMIN, UserRole.TEACHER, UserRole.STUDENT)
  @Get('me')
  async me(@CurrentUser() user: CurrentUserType): Promise<AuthenticatedUserView> {
    return this.auth.describe(user.userId);
  }
}
