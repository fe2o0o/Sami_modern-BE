import { Body, Controller, Get, Param, ParseUUIDPipe, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { ResponseMessage } from '../../common/decorators/response-message.decorator';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import { ManufacturingWageService } from './manufacturing-wage.service';
import { ManufacturingWagePaymentQueryDto, PayManufacturingWagesDto } from './dto/manufacturing-wage.dto';
import { HrReasonDto } from './dto/advance.dto';

/** Workers' manufacturing wages (أجور التصنيع): balances, per-employee detail, payments. */
@ApiTags('HR')
@ApiBearerAuth('access-token')
@Controller('hr/manufacturing-wages')
export class ManufacturingWageController {
  constructor(private readonly wages: ManufacturingWageService) {}

  @Get('balances')
  @RequirePermissions('manufacturing_wages.view')
  balances() {
    return this.wages.balances();
  }

  @Get('employees/:employeeId')
  @RequirePermissions('manufacturing_wages.view')
  employee(@Param('employeeId', ParseUUIDPipe) employeeId: string) {
    return this.wages.employee(employeeId);
  }

  @Get('payments')
  @RequirePermissions('manufacturing_wages.view')
  payments(@Query() q: ManufacturingWagePaymentQueryDto, @BranchScope() scope: string[] | null) {
    return this.wages.listPayments(scope, q.employeeId);
  }

  @Post('payments')
  @RequirePermissions('manufacturing_wages.pay')
  @ResponseMessage('تم صرف أجور التصنيع')
  pay(@Body() dto: PayManufacturingWagesDto, @CurrentUser() u: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.wages.pay(dto, u?.userId, scope);
  }

  @Post('payments/:id/reverse')
  @RequirePermissions('manufacturing_wages.reverse')
  @ResponseMessage('تم عكس صرف الأجور')
  reverse(@Param('id', ParseUUIDPipe) id: string, @Body() dto: HrReasonDto, @CurrentUser() u: AuthenticatedUser, @BranchScope() scope: string[] | null) {
    return this.wages.reverse(id, { reason: dto.reason, date: dto.date }, u?.userId, scope);
  }
}
