import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class UpdateNotificationRuleDto {
  @ApiProperty()
  @IsBoolean()
  enabled!: boolean;

  @ApiProperty({ description: 'Users holding the event permission' })
  @IsBoolean()
  notifyPermissionHolders!: boolean;

  @ApiProperty({ description: 'The employee the event is about (portal)' })
  @IsBoolean()
  notifyEmployee!: boolean;

  @ApiProperty({ description: 'Staff must see the employee branch' })
  @IsBoolean()
  branchScoped!: boolean;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  roleIds?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  userIds?: string[];
}
