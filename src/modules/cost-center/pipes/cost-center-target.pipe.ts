import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';
import { isUUID } from 'class-validator';
import { UNALLOCATED } from '../cost-center-dashboard.service';

/** A center id (uuid) or the literal `unallocated`. */
@Injectable()
export class CostCenterTargetPipe implements PipeTransform<string, string> {
  transform(value: string): string {
    if (value === UNALLOCATED || isUUID(value, '4')) return value;
    throw new BadRequestException('مركز التكلفة غير صحيح');
  }
}
