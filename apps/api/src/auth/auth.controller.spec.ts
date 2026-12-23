import { describe, expect, it } from 'vitest';
import { UserRole } from '@prisma/client';
import { ConfigService } from '@nestjs/config';
import type { Response } from 'express';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { TokenService } from './token.service';
import { AuditService } from '../audit/audit.service';
import { RecoveryService } from './recovery.service';

/**
 * Where the sign-in cookies are kept.
 *
 * This is the whole difference between a girl's browser being able to talk to
 * the API itself and being signed out the moment it tries. The cookie is
 * written by the API and read back by the API; while the website asks on her
 * behalf, both of those happen at the website's own address and a cookie that
 * belongs to that one host is exactly right. The day her browser calls the
 * API at a name of its own, a host-only cookie is one the browser will not
 * offer — the request arrives with nothing, and she is asked to sign in again
 * on a site she signed into a second ago.
 *
 * So the domain is a setting, and these say what it does at both of its
 * settings, including the one that is easy to forget: signing out has to name
 * the same place, or it clears a cookie nobody has and leaves the real one
 * where it was.
 */
describe('AuthController cookies', () => {
  /** A response that records what was done to it rather than sending it. */
  function recorder() {
    const set: { name: string; value: string; options: Record<string, unknown> }[] = [];
    const cleared: { name: string; options: Record<string, unknown> }[] = [];

    const response = {
      cookie(name: string, value: string, options: Record<string, unknown>) {
        set.push({ name, value, options });
        return response;
      },
      clearCookie(name: string, options: Record<string, unknown>) {
        cleared.push({ name, options });
        return response;
      },
    } as unknown as Response;

    return { response, set, cleared };
  }

  function controllerWith(env: Record<string, string | undefined>) {
    const config = { get: (key: string) => env[key] } as unknown as ConfigService;

    const tokens = {
      cookieLifeMs: 1_000,
      issue: async () => ({ accessToken: 'a', refreshToken: 'r' }),
    } as unknown as TokenService;

    const auth = {
      login: async () => ({
        user: { id: 'u1', username: 'sara', role: UserRole.STUDENT },
        tokens: { accessToken: 'a', refreshToken: 'r' },
      }),
    } as unknown as AuthService;

    const audit = { record: async () => undefined } as unknown as AuditService;
    const recovery = {} as unknown as RecoveryService;

    const controller = new AuthController(auth, tokens, audit, config, recovery);

    // The two are private because nothing outside the controller should be
    // setting sign-in cookies. They are reached here, and only here, because
    // what they write is the thing under test.
    const asInternals = controller as unknown as {
      setCookies(response: Response, pair: { accessToken: string; refreshToken: string }): void;
      clearCookies(response: Response): void;
    };

    return asInternals;
  }

  it('keeps a cookie to one host when no domain is named', () => {
    const controller = controllerWith({ NODE_ENV: 'production' });
    const { response, set } = recorder();

    controller.setCookies(response, { accessToken: 'a', refreshToken: 'r' });

    expect(set).toHaveLength(2);
    for (const cookie of set) {
      expect(cookie.options.domain).toBeUndefined();
      expect(cookie.options.httpOnly).toBe(true);
      expect(cookie.options.secure).toBe(true);
    }
  });

  it('hands the cookie to every name under the domain when one is named', () => {
    const controller = controllerWith({
      NODE_ENV: 'production',
      COOKIE_DOMAIN: '.smart-shift.online',
    });
    const { response, set } = recorder();

    controller.setCookies(response, { accessToken: 'a', refreshToken: 'r' });

    expect(set.map((cookie) => cookie.options.domain)).toEqual([
      '.smart-shift.online',
      '.smart-shift.online',
    ]);
  });

  it('stays same-site, so the browser still sends it to the API', () => {
    const controller = controllerWith({
      NODE_ENV: 'production',
      COOKIE_DOMAIN: '.smart-shift.online',
    });
    const { response, set } = recorder();

    controller.setCookies(response, { accessToken: 'a', refreshToken: 'r' });

    // `lax` is about sites, not hosts. A name under the same domain is the
    // same site, so this is sent; `none` would be needed only for a genuinely
    // different site, and would then be blocked outright on the phones these
    // girls use.
    for (const cookie of set) expect(cookie.options.sameSite).toBe('lax');
  });

  it('signs out of the same place it signed in to', () => {
    const controller = controllerWith({
      NODE_ENV: 'production',
      COOKIE_DOMAIN: '.smart-shift.online',
    });
    const { response, cleared } = recorder();

    controller.clearCookies(response);

    expect(cleared).toHaveLength(2);
    for (const cookie of cleared) {
      expect(cookie.options.domain).toBe('.smart-shift.online');
      expect(cookie.options.path).toBe('/');
    }
  });

  it('clears a host-only cookie when that is what it set', () => {
    const controller = controllerWith({ NODE_ENV: 'production' });
    const { response, cleared } = recorder();

    controller.clearCookies(response);

    for (const cookie of cleared) expect(cookie.options.domain).toBeUndefined();
  });

  it('ignores a domain that is only blank space', () => {
    const controller = controllerWith({ NODE_ENV: 'production', COOKIE_DOMAIN: '   ' });
    const { response, set } = recorder();

    controller.setCookies(response, { accessToken: 'a', refreshToken: 'r' });

    for (const cookie of set) expect(cookie.options.domain).toBeUndefined();
  });
});
