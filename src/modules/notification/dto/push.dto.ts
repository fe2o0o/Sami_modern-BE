import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsISO8601, IsOptional, IsString, MaxLength, ValidateNested } from 'class-validator';

class PushKeysDto {
  @ApiProperty()
  @IsString()
  @MaxLength(120)
  p256dh!: string;

  @ApiProperty()
  @IsString()
  @MaxLength(60)
  auth!: string;
}

/** The browser's PushSubscription (JSON form). */
export class PushSubscribeDto {
  @ApiProperty()
  @IsString()
  @MaxLength(1000)
  endpoint!: string;

  @ApiProperty({ type: PushKeysDto })
  @ValidateNested()
  @Type(() => PushKeysDto)
  keys!: PushKeysDto;
}

export class PushEndpointDto {
  @ApiProperty()
  @IsString()
  @MaxLength(1000)
  endpoint!: string;
}

export class PushMuteDto extends PushEndpointDto {
  @ApiPropertyOptional({ description: 'Muted until (ISO); omit / null to unmute' })
  @IsOptional()
  @IsISO8601()
  until?: string | null;
}
