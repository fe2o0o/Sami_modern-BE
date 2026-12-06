import { Body, Controller, Get, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { CancelContractDto, ContractQueryDto, CreateContractDto, SaveSpecDto, UpdateContractDto } from './dto/sales-contract.dto';
import { SalesContractService } from './sales-contract.service';

@ApiTags('Sales Contracts')
@ApiBearerAuth('access-token')
@Controller('sales/contracts')
export class SalesContractController {
  constructor(private readonly service: SalesContractService) {}

  @Get('templates')
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'قوالب المواصفات النشطة بحقولها' })
  templates() {
    return this.service.templates();
  }

  @Get('contractable/:invoiceId')
  @RequirePermissions('contracts.create')
  @ApiOperation({ summary: 'أصناف التصنيع في الفاتورة والكميات المتاحة للتعاقد' })
  contractable(@Param('invoiceId', ParseUUIDPipe) invoiceId: string, @BranchScope() scope: string[] | null) {
    return this.service.contractable(invoiceId, scope);
  }

  @Get()
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'قائمة العقود' })
  findAll(@Query() q: ContractQueryDto, @BranchScope() scope: string[] | null) {
    return this.service.findAll(q, scope);
  }

  @Get(':id')
  @RequirePermissions('contracts.view')
  @ApiOperation({ summary: 'تفاصيل العقد' })
  findOne(@Param('id', ParseUUIDPipe) id: string, @BranchScope() scope: string[] | null) {
    return this.service.findOne(id, scope);
  }

  @Post()
  @RequirePermissions('contracts.create')
  @ResponseMessage('تم إنشاء العقد')
  @ApiOperation({ summary: 'إنشاء عقد (مسودة) من فاتورة مبيعات مُرحّلة' })
  create(@Body() dto: CreateContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.create(dto, actorId, scope);
  }

  @Patch(':id')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ بيانات العقد')
  @ApiOperation({ summary: 'تعديل رأس العقد (مسودة)' })
  update(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.update(id, dto, actorId, scope);
  }

  @Put(':id/items/:itemId/spec')
  @RequirePermissions('contracts.edit')
  @ResponseMessage('تم حفظ المواصفات')
  @ApiOperation({ summary: 'حفظ مواصفات صنف في العقد (مسودة)' })
  saveSpec(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Body() dto: SaveSpecDto,
    @CurrentUser('userId') actorId: string,
    @BranchScope() scope: string[] | null,
  ) {
    return this.service.saveSpec(id, itemId, dto, actorId, scope);
  }

  @Post(':id/cancel')
  @RequirePermissions('contracts.cancel')
  @ResponseMessage('تم إلغاء العقد')
  @ApiOperation({ summary: 'إلغاء عقد لم يُؤكَّد — لا يؤثر على الفاتورة أو التصنيع' })
  cancel(@Param('id', ParseUUIDPipe) id: string, @Body() dto: CancelContractDto, @CurrentUser('userId') actorId: string, @BranchScope() scope: string[] | null) {
    return this.service.cancel(id, dto, actorId, scope);
  }
}
