import { Controller, Get } from '@nestjs/common';
import { Public } from '../auth/decorators/public.decorator';
import { PrismaService } from '../prisma/prisma.service';

/**
 * GET /api/v1/health
 *
 * Used to confirm the API is running and can reach the database. Deliberately
 * exposes nothing about the data itself.
 *
 * It also says which build is answering, as the first seven characters of the
 * commit the host built from. Without it there is no way to tell a deployed
 * fix from a fix that is still waiting to deploy, which is a question asked
 * every time a repair goes out. It names a commit of a private repository and
 * nothing else: no path, no dependency, no address, no secret.
 */
@Controller('health')
export class HealthController {
  constructor(private readonly prisma: PrismaService) {}

  @Public()
  @Get()
  async check(): Promise<{ status: string; database: string; build: string; timestamp: string }> {
    let database = 'unreachable';

    try {
      await this.prisma.$queryRaw`SELECT 1`;
      database = 'connected';
    } catch {
      // Swallow the detail on purpose: connection strings and driver errors
      // must never be returned to a caller.
      database = 'unreachable';
    }

    return {
      status: database === 'connected' ? 'ok' : 'degraded',
      database,
      // Render names the commit it built; anywhere else this stays unknown
      // rather than guessing, because a wrong build id is worse than none.
      build: (process.env.RENDER_GIT_COMMIT ?? process.env.BUILD_SHA ?? 'unknown').slice(0, 7),
      timestamp: new Date().toISOString(),
    };
  }
}
