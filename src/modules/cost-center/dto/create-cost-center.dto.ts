import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import { CostCenterType } from '../enums/cost-center.enum';

export class CreateCostCenterDto {
  @ApiProperty({ example: '11' })
  @IsString({ message: 'كود المركز مطلوب' })
  @IsNotEmpty({ message: 'كود المركز مطلوب' })
  @MaxLength(50, { message: 'كود المركز طويل جداً' })
  code!: string;

  @ApiProperty({ example: 'ورشة النجارة' })
  @IsString({ message: 'اسم المركز مطلوب' })
  @IsNotEmpty({ message: 'اسم المركز مطلوب' })
  @MaxLength(255)
  name!: string;

  @ApiPropertyOptional({ example: 'Carpentry workshop' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  nameEn?: string | null;

  @ApiPropertyOptional({ enum: CostCenterType })
  @IsOptional()
  @IsIn(Object.values(CostCenterType), { message: 'نوع المركز غير صحيح' })
  type?: CostCenterType;

  @ApiPropertyOptional({ format: 'uuid' })
  @IsOptional()
  @IsUUID('4', { message: 'المركز الأب غير صحيح' })
  parentId?: string | null;

  @ApiPropertyOptional({ default: false })
  @IsOptional()
  @IsBoolean()
  isHeader?: boolean;

  @ApiPropertyOptional({ default: true })
  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string | null;
}
