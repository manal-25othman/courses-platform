import { MiddlewareConsumer, Module, NestModule } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { addressSubject, attemptSubject } from './auth/guards/auth-throttle.guard';
import { JwtAuthGuard } from './auth/guards/jwt-auth.guard';
import { RolesGuard } from './auth/guards/roles.guard';
import { HealthModule } from './health/health.module';
import { PrismaModule } from './prisma/prisma.module';
import { EmailModule } from './email/email.module';
import { SettingsModule } from './settings/settings.module';
import { SettingsCacheMiddleware } from './settings/settings-cache.middleware';
import { StudentsModule } from './students/students.module';
import { AdminModule } from './admin/admin.module';
import { SchoolModule } from './school/school.module';
import { ContentModule } from './content/content.module';
import { GradesModule } from './grades/grades.module';
import { QuestionsModule } from './questions/questions.module';
import { LearningModule } from './learning/learning.module';
import { TeachersModule } from './teachers/teachers.module';
import { ProgressModule } from './progress/progress.module';
import { MessagesModule } from './messages/messages.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    // Applied only where it is declared, not to every endpoint, so normal use
    // of the app is never rate limited.
    //
    // Two limits, because they answer different questions. `auth` counts
    // attempts against one account, which is what guessing a password means
    // and what ten a minute was always meant to stop; see attemptSubject for
    // why the account and not the address. `address` is the coarse backstop
    // underneath it — one host may not spray attempts across many accounts —
    // and it counts an authenticated caller against her own account rather
    // than the address her whole class shares behind the website's proxy; see
    // addressSubject. Both apply only to the four endpoints that declare the
    // guard, so ordinary use of the app -- every screen a girl opens after
    // signing in -- reaches neither.
    //
    // The backstop's budget is a thousand a minute, not the hundred it was
    // (teacher, 2026-12-23: a class was locked out of signing in while the
    // girls were each on their own phone network). A girl signing in does not
    // reach the API from her own address. The website asks the API for her,
    // server to server, so every request on the platform arrives from the
    // website's address and the backstop's budget is the whole platform's,
    // shared -- a class of thirty signing in together, each retrying a
    // refused attempt, spends a hundred in seconds, and the next girl is told
    // to wait for something she did not do. A caller who goes at the API
    // directly, which is what guessing passwords from a script looks like,
    // still arrives from her own address and still meets this limit; and the
    // ten a minute against each account, which is what actually protects a
    // girl's password, is untouched. The honest fix is for her browser to
    // reach the API itself so the address is hers again. Until then this
    // number is set where a school cannot trip it.
    ThrottlerModule.forRoot([
      { name: 'auth', ttl: 60_000, limit: 10, getTracker: (req) => attemptSubject(req) },
      { name: 'address', ttl: 60_000, limit: 1_000, getTracker: (req) => addressSubject(req) },
    ]),
    PrismaModule,
    EmailModule,
    SettingsModule,
    AuditModule,
    AuthModule,
    StudentsModule,
    AdminModule,
    SchoolModule,
    ContentModule,
    GradesModule,
    QuestionsModule,
    LearningModule,
    TeachersModule,
    ProgressModule,
    MessagesModule,
    HealthModule,
  ],
  providers: [
    // Registered globally and in this order, so every endpoint is protected
    // unless it opts out. Authentication runs first, then the role check
    // (SRS 37, ARCHITECTURE 9.1).
    { provide: APP_GUARD, useClass: JwtAuthGuard },
    { provide: APP_GUARD, useClass: RolesGuard },
  ],
})
export class AppModule implements NestModule {
  /**
   * Every request gets its own settings cache, and only for as long as it
   * lasts. See settings-cache.ts for why that boundary is the point.
   */
  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(SettingsCacheMiddleware).forRoutes('*');
  }
}
