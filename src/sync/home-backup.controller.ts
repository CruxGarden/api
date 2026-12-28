import {
  BadRequestException,
  Body,
  Controller,
  ExecutionContext,
  UnauthorizedException,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthGuard } from '../common/guards/auth.guard';
import type { AuthRequest } from '../common/types/interfaces';
import { HomeBackupService, MAX_HOME_OBJECT } from './home-backup.service';

function only(body: unknown, key: string) {
  const keys = body && typeof body === 'object' ? Object.keys(body) : [];
  if (keys.length !== 1 || keys[0] !== key)
    throw new BadRequestException('Invalid Home backup request');
}

// AuthGuard supports anonymous demo access to the local Nursery. A hosted
// backup must always have its own bearer, including during development.
class SignedBackupGuard extends AuthGuard {
  canActivate(context: ExecutionContext) {
    const request = context.switchToHttp().getRequest<AuthRequest>();
    if (!/^Bearer \S+$/.test(request.headers.authorization ?? ''))
      throw new UnauthorizedException();
    return super.canActivate(context);
  }
}

@ApiBearerAuth()
@ApiTags('home-backups')
@Controller('home-backups')
@UseGuards(SignedBackupGuard)
export class HomeBackupController {
  constructor(private readonly backup: HomeBackupService) {}

  @Put('objects/:id')
  @Throttle({ default: { ttl: 60000, limit: 600 } })
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { files: 1, fields: 0, fileSize: MAX_HOME_OBJECT },
    }),
  )
  put(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: AuthRequest,
  ) {
    return this.backup.put(req.account.id, id, file?.buffer);
  }

  @Get('objects/:id')
  @Throttle({ default: { ttl: 60000, limit: 600 } })
  async get(
    @Param('id') id: string,
    @Req() req: AuthRequest,
    @Res() res: Response,
  ) {
    const data = await this.backup.get(req.account.id, id);
    res.set({
      'Cache-Control': 'private, no-store',
      'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Content-Length': String(data.length),
    });
    res.end(data);
  }

  @Post('missing')
  @HttpCode(200)
  missing(@Body() body: { ids: string[] }, @Req() req: AuthRequest) {
    only(body, 'ids');
    return this.backup.missing(req.account.id, body.ids);
  }

  @Post('snapshots')
  @HttpCode(200)
  publish(@Body() body: { id: string }, @Req() req: AuthRequest) {
    only(body, 'id');
    return this.backup.publish(req.account.id, body.id);
  }

  @Get('usage')
  @Header('Cache-Control', 'private, no-store')
  usage(@Req() req: AuthRequest) {
    return this.backup.allowance(req.account.id);
  }

  @Get('snapshots')
  @Header('Cache-Control', 'private, no-store')
  list(@Req() req: AuthRequest, @Query('cursor') cursor?: string) {
    return this.backup.list(req.account.id, cursor);
  }

  @Delete()
  @HttpCode(204)
  clear(@Req() req: AuthRequest) {
    return this.backup.clear(req.account.id);
  }
}
