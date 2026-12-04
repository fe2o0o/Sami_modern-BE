import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsISO8601, IsOptional } from 'class-validator';

export class NotificationPollDto {
  @ApiPropertyOptional({ description: 'Cursor returned by the previous poll (pass it back as is)' })
  @IsOptional()
  @IsISO8601()
  after?: string;
}
