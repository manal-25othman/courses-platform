import { Module } from '@nestjs/common';
import { AuthModule } from '../auth/auth.module';
import { StudentsController } from './students.controller';
import { StudentsService } from './students.service';
import { StudentsImportController } from './import/import.controller';
import { StudentsImportService } from './import/import.service';

@Module({
  imports: [AuthModule],
  // The import controller is listed first so its three-segment routes are
  // matched before the student controller's ":id", which would otherwise read
  // "import" as a student's id.
  controllers: [StudentsImportController, StudentsController],
  providers: [StudentsService, StudentsImportService],
})
export class StudentsModule {}
