import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Header,
  Post,
  StreamableFile,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { UserRole } from '@prisma/client';
import { Roles } from '../../auth/decorators/roles.decorator';
import { CurrentUser } from '../../auth/decorators/current-user.decorator';
import { CurrentUser as Actor } from '../../auth/auth.types';
import { StudentsImportService, MAX_FILE_BYTES } from './import.service';
import {
  AccountSheetDto,
  CommitImportDto,
  PreviewImportDto,
} from './dto/import.dto';

/**
 * The part of an uploaded file this needs.
 *
 * Declared here rather than taken from multer's own type package: it is two
 * fields, and a dependency added for two fields is a dependency to keep up to
 * date for ever.
 */
interface UploadedSpreadsheet {
  buffer: Buffer;
  size: number;
  originalname: string;
}

/**
 * Adding a class of girls from the register the school already keeps.
 *
 * Three calls in order, and the middle one is the point: she uploads, she is
 * shown every row and what will happen to it, and only then does she confirm.
 * Nothing between the upload and the confirmation writes anything.
 */
@Controller('students/import')
export class StudentsImportController {
  constructor(private readonly imports: StudentsImportService) {}

  /** The empty register, with the headings this understands and two examples. */
  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Get('template')
  @Header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @Header(
    'Content-Disposition',
    "attachment; filename=\"students-template.xlsx\"; filename*=UTF-8''%D9%82%D8%A7%D8%A6%D9%85%D8%A9-%D8%A7%D9%84%D8%B7%D8%A7%D9%84%D8%A8%D8%A7%D8%AA.xlsx",
  )
  template(): StreamableFile {
    return new StreamableFile(this.imports.template());
  }

  /**
   * Reads the file and reports what would happen. Writes nothing.
   *
   * The file is held in memory rather than written to a temporary directory.
   * It is a few kilobytes, it is needed for the length of one request, and a
   * register of children's names does not want to be left on a disk.
   */
  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Post('preview')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: MAX_FILE_BYTES, files: 1 },
    }),
  )
  async preview(
    @CurrentUser() actor: Actor,
    @Body() dto: PreviewImportDto,
    @UploadedFile() file?: UploadedSpreadsheet,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('No file arrived. Choose the file and try again.');
    }

    return this.imports.preview(actor, dto.gradeLevelId, file.buffer);
  }

  /**
   * Creates the accounts she confirmed, and returns each girl's password once.
   *
   * All of them or none: a half-finished import leaves a teacher with no way
   * of knowing which girls she still has to add.
   */
  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Post('commit')
  async commit(@CurrentUser() actor: Actor, @Body() dto: CommitImportDto) {
    return { accounts: await this.imports.commit(actor, dto.gradeLevelId, dto.rows) };
  }

  /**
   * Arranges what the commit returned as a sheet she can print and hand out.
   *
   * She sends the accounts back because the server does not have them: the
   * passwords were generated, hashed and forgotten. This endpoint reads
   * nothing and writes nothing -- it is a file formatter, and it can only
   * return what the caller already holds.
   */
  @Roles(UserRole.TEACHER, UserRole.ADMIN)
  @Post('sheet')
  @Header('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  @Header(
    'Content-Disposition',
    "attachment; filename=\"student-accounts.xlsx\"; filename*=UTF-8''%D8%AD%D8%B3%D8%A7%D8%A8%D8%A7%D8%AA-%D8%A7%D9%84%D8%B7%D8%A7%D9%84%D8%A8%D8%A7%D8%AA.xlsx",
  )
  sheet(@Body() dto: AccountSheetDto): StreamableFile {
    return new StreamableFile(this.imports.sheet(dto.accounts));
  }
}
