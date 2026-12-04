import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsDateString, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PaginationQueryDto } from '../../../common/dto/pagination-query.dto';

export class NotificationLogQueryDto extends PaginationQueryDto {
  @ApiPropertyOptional({ description: 'Module key (hr, …)' }) @IsOptional() @IsString() @MaxLength(40) module?: string;
  @ApiPropertyOptional({ description: 'Notification type, e.g. leave_request.created' }) @IsOptional() @IsString() @MaxLength(60) type?: string;
  @ApiPropertyOptional({ enum: ['user', 'employee'] }) @IsOptional() @IsIn(['user', 'employee']) recipientKind?: 'user' | 'employee';
  @ApiPropertyOptional() @IsOptional() @IsUUID('all') userId?: string;
  @ApiPropertyOptional() @IsOptional() @IsUUID('all') employeeId?: string;
  @ApiPropertyOptional({ enum: ['read', 'unread'] }) @IsOptional() @IsIn(['read', 'unread']) readState?: 'read' | 'unread';
  @ApiPropertyOptional({ enum: ['info', 'success', 'warning', 'danger'] }) @IsOptional() @IsIn(['info', 'success', 'warning', 'danger']) severity?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() dateFrom?: string;
  @ApiPropertyOptional() @IsOptional() @IsDateString() dateTo?: string;
}
