import 'reflect-metadata';
import { ValidationPipe, Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import cookieParser from 'cookie-parser';
import { json } from 'express';
import { AppModule } from './app.module';
import { RlsDenialFilter } from './common/rls-denial.filter';
import { trustedProxyHops } from './common/trusted-proxy';

async function bootstrap(): Promise<void> {
  const app = await NestFactory.create<NestExpressApplication>(AppModule);

  // Who the caller is, when somebody else is holding the socket. Every hosted
  // deployment puts a TLS terminator in front of this process, and until
  // Express is told how far to look, it reads that proxy's address as the
  // caller's — the same address for every girl in the school. The sign-in
  // limit is counted per address, so the whole platform would share ten
  // attempts a minute. See common/trusted-proxy.ts for why this is a count
  // and not a boolean.
  app.set('trust proxy', trustedProxyHops(process.env.TRUSTED_PROXY_HOPS));

  // All routes live under /api/v1 so a future mobile app can pin to a version
  // while the web app moves on (ARCHITECTURE 13.1, SRS 43).
  app.setGlobalPrefix('api/v1');

  // The website receives its tokens in httpOnly cookies, which this reads.
  app.use(cookieParser());

  // A teacher's grammar picture is capped at 2 MB and arrives base64-encoded,
  // which is about a third larger again. Express allows 100 kB by default, so
  // the limit is raised to fit one — and no further, because a larger body is
  // a larger thing to reject. The picture itself is checked again in the
  // content service, which is where the real limit lives.
  app.use(json({ limit: '4mb' }));

  // Reject anything that does not match its declared shape, before it reaches
  // the domain (SRS 37 input validation).
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
    }),
  );

  // A query the row-level policies refuse is answered "not found", so a
  // stranger cannot tell another school's content from an address with
  // nothing behind it.
  app.useGlobalFilters(new RlsDenialFilter());

  /*
    Which websites may call this API, as a list rather than one name.

    Moving to a custom domain is two changes that cannot be made at the same
    instant: the website starts answering on the new address, and this has to
    already accept it. With room for one name, the order is a choice between
    a broken window before the switch and a broken window after it — and the
    break is a quiet one, because the site loads and only the data is missing.

    A comma-separated list removes the choice. Both addresses are allowed
    through the move, and the old one is dropped afterwards. It is still a
    list of names somebody typed, so nothing is loosened: an origin that is
    not on it is refused exactly as before.
  */
  const corsOrigin = (process.env.CORS_ORIGIN ?? 'http://localhost:3000')
    .split(',')
    .map((origin) => origin.trim())
    .filter((origin) => origin.length > 0);

  app.enableCors({
    // One name stays one name: handing an array of one to the CORS layer
    // behaves the same, but this keeps the common case obvious in a log.
    origin: corsOrigin.length === 1 ? corsOrigin[0] : corsOrigin,
    credentials: true,
    /*
      How long a browser may remember that it asked.

      A page on one address calling an API on another has the browser ask
      permission first, in a request of its own, before the real one. Without
      this it asks again for every path it has not used before — on a screen
      that calls a handful of them, that is a handful of extra round trips to
      Frankfurt before any of the work starts.

      A day is the longest Chrome will keep an answer; Firefox keeps a day,
      Safari rather less. Asking for more is not refused, it is quietly
      trimmed, so this asks for exactly what the most generous of them will
      hold. The answer being cached changes nothing about what is allowed:
      an origin not on the list above is refused when it asks, cached or not.
    */
    maxAge: 86_400,
  });

  // PORT first, because that is the one a host assigns. Render, Railway, Fly
  // and Heroku all pick a port, put it there, and route to it; a service that
  // ignores it binds somewhere nothing is listening and the deploy fails its
  // health check for reasons that look nothing like the cause. API_PORT stays
  // for local use, where it is the developer who chooses.
  const port = Number(process.env.PORT ?? process.env.API_PORT ?? 3001);

  // Every interface, not just loopback: a container's health check and its
  // router both arrive from outside the process.
  await app.listen(port, '0.0.0.0');

  new Logger('Bootstrap').log(`API listening on port ${port}, under /api/v1`);
}

void bootstrap();
