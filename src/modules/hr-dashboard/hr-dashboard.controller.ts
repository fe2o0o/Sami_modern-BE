import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { RequirePermissions } from '../permissions/decorators/require-permissions.decorator';
import { BranchScope } from '../auth/decorators/branch-scope.decorator';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthenticatedUser } from '../auth/interfaces/jwt-payload.interface';
import type { BranchScope as BranchScopeType } from '../../common/utils/branch-scope.util';
import { HrDashboardQueryDto } from './dto/hr-dashboard-query.dto';
import { HrDashboardService } from './hr-dashboard.service';
import { HrAttendanceDashboardService } from './hr-attendance-dashboard.service';
import { HrPayrollDashboardService } from './hr-payroll-dashboard.service';

export const HR_DASHBOARD = 'hr_dashboard.view';

const can = (u: AuthenticatedUser | undefined, key: string) =>
  !!u?.isSuperAdmin || (u?.permissions ?? []).includes(key);

/**
 * HR dashboard — read-only aggregates behind the dashboard's HR tab. Every
 * route needs `hr_dashboard.view` plus the permission of the area it reads.
 * Pay figures are never sent without `payroll.view`; per-employee pay also
 * needs `hr_salary.view`, and advances `advances.view`.
 */
@ApiTags('HR Dashboard')
@ApiBearerAuth('access-token')
@Controller('hr-dashboard')
export class HrDashboardController {
  constructor(
    private readonly hr: HrDashboardService,
    private readonly attendanceDash: HrAttendanceDashboardService,
    private readonly payrollDash: HrPayrollDashboardService,
  ) {}

  @Get('overview')
  @RequirePermissions(HR_DASHBOARD, 'hr.view')
  @ApiOperation({
    summary:
      'مؤشرات الموارد البشرية: عدد الموظفين والتعيينات والمغادرة والدوران، مع الحضور والرواتب لمن يملك صلاحيتها',
  })
  overview(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.hr.overview(q, scope, {
      attendance: can(user, 'attendance.view'),
      payroll: can(user, 'payroll.view'),
    });
  }

  @Get('workforce')
  @RequirePermissions(HR_DASHBOARD, 'hr.view')
  @ApiOperation({
    summary:
      'الأقسام والقوى العاملة: التوزيع حسب القسم والتعاقد والنوع والعمر والأقدمية والدرجة والفرع',
  })
  workforce(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.hr.workforce(q, scope);
  }

  @Get('lifecycle')
  @RequirePermissions(HR_DASHBOARD, 'hr.view')
  @ApiOperation({
    summary:
      'دورة حياة الموظف: التعيينات والمغادرة والدوران وتغييرات الحالة والعقود القريبة من الانتهاء',
  })
  lifecycle(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.hr.lifecycle(q, scope);
  }

  @Get('attendance')
  @RequirePermissions(HR_DASHBOARD, 'attendance.view')
  @ApiOperation({
    summary:
      'الحضور والغياب: النسب والتأخير والإضافي حسب الفترة والقسم والموظف (حتى 93 يومًا)',
  })
  attendance(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
  ) {
    return this.attendanceDash.attendance(q, scope);
  }

  @Get('leaves')
  @RequirePermissions(HR_DASHBOARD, 'leaves.view')
  @ApiOperation({
    summary:
      'الإجازات والطلبات: الإجازات حسب النوع والحالة، المعلّق، في إجازة الآن، طلبات الموظفين والأذونات لمن يملك صلاحيتها',
  })
  leaves(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.attendanceDash.leaves(q, scope, {
      requests: can(user, 'hr_requests.view'),
      permissions: can(user, 'work_permissions.view'),
    });
  }

  @Get('payroll')
  @RequirePermissions(HR_DASHBOARD, 'payroll.view')
  @ApiOperation({
    summary:
      'الرواتب والتعويضات: من المسيرات المعتمدة فقط — الإجمالي والصافي والمكونات والأقسام والمسيرات والسلف',
  })
  payroll(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.payrollDash.payroll(q, scope, {
      perEmployee: can(user, 'hr_salary.view'),
      advances: can(user, 'advances.view'),
    });
  }

  @Get('alerts')
  @RequirePermissions(HR_DASHBOARD)
  @ApiOperation({
    summary: 'تنبيهات الموارد البشرية — كل نوع يظهر فقط لمن يملك صلاحية مصدره',
  })
  alerts(
    @Query() q: HrDashboardQueryDto,
    @BranchScope() scope: BranchScopeType,
    @CurrentUser() user: AuthenticatedUser,
  ) {
    return this.hr.alerts(q, scope, {
      hr: can(user, 'hr.view'),
      attendance: can(user, 'attendance.view'),
      leaves: can(user, 'leaves.view'),
      requests: can(user, 'hr_requests.view'),
      documents: can(user, 'hr_documents.view'),
      payroll: can(user, 'payroll.view'),
    });
  }
}
