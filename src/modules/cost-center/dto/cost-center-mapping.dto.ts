import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsUUID,
  ValidateIf,
} from 'class-validator';

export const COST_CENTER_MAPPING_KINDS = [
  'branch',
  'department',
  'employee',
  'stage',
  'warehouse',
  'internal',
  'external',
] as const;
export type CostCenterMappingKind = (typeof COST_CENTER_MAPPING_KINDS)[number];

/** Link one branch / department / employee / stage / warehouse (or a setting) to a center. */
export class SetCostCenterMappingDto {
  @ApiProperty({ enum: COST_CENTER_MAPPING_KINDS })
  @IsIn([...COST_CENTER_MAPPING_KINDS])
  kind!: CostCenterMappingKind;

  /** The branch / department / … id; not used for `internal` / `external`. */
  @ApiPropertyOptional()
  @ValidateIf(
    (o: SetCostCenterMappingDto) =>
      o.kind !== 'internal' && o.kind !== 'external',
  )
  @IsUUID()
  id?: string;

  /** null clears the link. */
  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID()
  costCenterId?: string | null;
}

export class SetRequireCostCenterDto {
  @ApiProperty()
  @IsBoolean()
  requireCostCenter!: boolean;
}
