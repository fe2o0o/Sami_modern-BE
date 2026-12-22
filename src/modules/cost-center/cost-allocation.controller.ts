import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { CostAllocationService } from './cost-allocation.service';
import {
  CostAllocationPeriodDto,
  ReverseCostAllocationDto,
  SaveCostAllocationRuleDto,
} from './dto/cost-allocation.dto';

/** «توزيع المصاريف المشتركة» — distribution keys and monthly allocation entries. */
@ApiTags('Cost Allocation')
@ApiBearerAuth('access-token')
@Controller('cost-centers/allocation')
export class CostAllocationController {
  constructor(private readonly service: CostAllocationService) {}

  @Get('rules')
  @RequirePermissions('cost_allocation.view')
  @ApiOperation({ summary: 'مفاتيح التوزيع' })
  listRules() {
    return this.service.listRules();
  }

  @Post('rules')
  @RequirePermissions('cost_allocation.create')
  @ResponseMessage('تم إنشاء مفتاح التوزيع')
  @ApiOperation({ summary: 'إضافة مفتاح توزيع' })
  createRule(
    @Body() dto: SaveCostAllocationRuleDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.createRule(dto, actorId);
  }

  @Put('rules/:id')
  @RequirePermissions('cost_allocation.edit')
  @ResponseMessage('تم حفظ مفتاح التوزيع')
  @ApiOperation({ summary: 'تعديل مفتاح توزيع' })
  updateRule(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveCostAllocationRuleDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.updateRule(id, dto, actorId);
  }

  @Delete('rules/:id')
  @RequirePermissions('cost_allocation.delete')
  @ResponseMessage('تم حذف مفتاح التوزيع')
  @ApiOperation({ summary: 'حذف مفتاح توزيع' })
  removeRule(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.removeRule(id, actorId);
  }

  @Get('runs')
  @RequirePermissions('cost_allocation.view')
  @ApiOperation({ summary: 'قيود التوزيع المرحّلة' })
  listRuns() {
    return this.service.listRuns();
  }

  @Get('preview/:periodId')
  @RequirePermissions('cost_allocation.view')
  @ApiOperation({ summary: 'معاينة توزيع فترة (بدون ترحيل)' })
  preview(@Param('periodId', ParseUUIDPipe) periodId: string) {
    return this.service.preview(periodId);
  }

  @Post('runs')
  @RequirePermissions('cost_allocation.post')
  @ResponseMessage('تم ترحيل قيد التوزيع')
  @ApiOperation({ summary: 'ترحيل توزيع فترة' })
  post(
    @Body() dto: CostAllocationPeriodDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.post(dto.accountingPeriodId, dto.notes, actorId);
  }

  @Post('runs/:id/reverse')
  @RequirePermissions('cost_allocation.reverse')
  @ResponseMessage('تم عكس قيد التوزيع')
  @ApiOperation({ summary: 'عكس توزيع' })
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseCostAllocationDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.reverse(id, dto.reason, actorId);
  }
}
