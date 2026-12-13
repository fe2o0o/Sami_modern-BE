import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CostCenterService } from './cost-center.service';
import { CreateCostCenterDto } from './dto/create-cost-center.dto';
import { UpdateCostCenterDto } from './dto/update-cost-center.dto';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';

@ApiTags('Cost Centers')
@ApiBearerAuth('access-token')
@Controller('cost-centers')
export class CostCenterController {
  constructor(private readonly service: CostCenterService) {}

  @Get('tree')
  @RequirePermissions('cost_centers.view')
  @ApiOperation({ summary: 'شجرة مراكز التكلفة' })
  tree() {
    return this.service.tree();
  }

  @Get(':id')
  @RequirePermissions('cost_centers.view')
  @ApiOperation({ summary: 'عرض مركز تكلفة' })
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.findOne(id);
  }

  @Post()
  @RequirePermissions('cost_centers.create')
  @ResponseMessage('تم إنشاء مركز التكلفة')
  @ApiOperation({ summary: 'إضافة مركز تكلفة' })
  create(
    @Body() dto: CreateCostCenterDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.create(dto, actorId);
  }

  @Put(':id')
  @RequirePermissions('cost_centers.edit')
  @ResponseMessage('تم تعديل مركز التكلفة')
  @ApiOperation({ summary: 'تعديل مركز تكلفة' })
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCostCenterDto,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.update(id, dto, actorId);
  }

  @Patch(':id/toggle-active')
  @RequirePermissions('cost_centers.edit')
  @ResponseMessage('تم تحديث حالة مركز التكلفة')
  @ApiOperation({ summary: 'تفعيل / إيقاف مركز تكلفة' })
  toggleActive(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.toggleActive(id, actorId);
  }

  @Delete(':id')
  @RequirePermissions('cost_centers.delete')
  @ResponseMessage('تم حذف مركز التكلفة')
  @ApiOperation({ summary: 'حذف مركز تكلفة' })
  remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser('userId') actorId: string,
  ) {
    return this.service.remove(id, actorId);
  }
}
