import { LookupLanguageInterceptor } from './lookup-language.interceptor';
import { Controller, Get, Param, ParseUUIDPipe, Query, UseInterceptors } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { LookupsService } from './lookups.service';

@ApiTags('Lookups')
@ApiBearerAuth('access-token')
@UseInterceptors(LookupLanguageInterceptor)
@Controller('lookups')
export class LookupsController {
  constructor(private readonly lookupsService: LookupsService) {}

  @Get('roles')
  @ApiOperation({ summary: 'قائمة الأدوار' })
  roles() {
    return this.lookupsService.roles();
  }

  @Get('branches')
  @ApiOperation({ summary: 'قائمة الفروع' })
  branches() {
    return this.lookupsService.branches();
  }

  @Get('fiscal-years')
  @ApiOperation({ summary: 'قائمة السنوات المالية' })
  fiscalYears() {
    return this.lookupsService.fiscalYears();
  }

  @Get('posting-accounts')
  @ApiOperation({ summary: 'قائمة الحسابات القابلة للترحيل (النشطة فقط)' })
  postingAccounts() {
    return this.lookupsService.postingAccounts();
  }

  @Get('product-account-options')
  @ApiOperation({ summary: 'الحسابات المسموح بها لحسابات المنتج/التصنيف (مخزون، تكلفة، إيراد)' })
  productAccountOptions() {
    return this.lookupsService.productAccountOptions();
  }

  @Get('cash-accounts')
  @ApiOperation({ summary: 'حسابات النقدية (لربط الخزائن)' })
  cashAccounts() {
    return this.lookupsService.cashAccounts();
  }

  @Get('bank-accounts')
  @ApiOperation({ summary: 'حسابات البنوك (لربط الحسابات البنكية)' })
  bankAccounts() {
    return this.lookupsService.bankAccounts();
  }

  @Get('subledger-accounts')
  @ApiOperation({ summary: 'حسابات المراقبة والخزائن/البنوك المرتبطة بدفاتر مساعدة (لشاشة القيود)' })
  subledgerAccounts() {
    return this.lookupsService.subledgerAccounts();
  }

  @Get('manufacturing-plan/:productId')
  @ApiOperation({ summary: 'خطة تصنيع منتج: مكوّنات الـ BOM ومراحل التصنيع بأسعارها والتكلفة التقديرية' })
  @ApiQuery({ name: 'quantity', required: false })
  manufacturingPlan(@Param('productId', ParseUUIDPipe) productId: string, @Query('quantity') quantity?: string) {
    return this.lookupsService.manufacturingPlan(productId, Number(quantity) || 1);
  }

  @Get('manufacturing-stages')
  @ApiOperation({ summary: 'مراحل التصنيع النشطة' })
  manufacturingStages() {
    return this.lookupsService.manufacturingStages();
  }

  @Get('units')
  @ApiOperation({ summary: 'قائمة وحدات القياس' })
  units() {
    return this.lookupsService.units();
  }

  @Get('brands')
  @ApiOperation({ summary: 'قائمة العلامات التجارية' })
  brands() {
    return this.lookupsService.brands();
  }

  @Get('product-categories')
  @ApiOperation({ summary: 'قائمة تصنيفات المنتجات' })
  productCategories() {
    return this.lookupsService.productCategories();
  }

  @Get('products')
  @ApiOperation({ summary: 'قائمة المنتجات' })
  products() {
    return this.lookupsService.products();
  }

  @Get('customers')
  @ApiOperation({ summary: 'قائمة العملاء' })
  customers() {
    return this.lookupsService.customers();
  }

  @Get('suppliers')
  @ApiOperation({ summary: 'قائمة الموردين' })
  suppliers() {
    return this.lookupsService.suppliers();
  }

  @Get('employees')
  @ApiQuery({ name: 'branchId', required: false })
  @ApiOperation({ summary: 'قائمة الموظفين مع نسبة العمولة (اختياريًا حسب الفرع)' })
  employees(@Query('branchId') branchId?: string) {
    return this.lookupsService.employees(branchId);
  }

  @Get('cost-centers')
  @ApiOperation({ summary: 'مراكز التكلفة الفرعية النشطة (لسطور القيود والسندات)' })
  costCenters() {
    return this.lookupsService.costCenters();
  }

  @Get('departments')
  @ApiOperation({ summary: 'قائمة الأقسام' })
  departments() {
    return this.lookupsService.departments();
  }

  @Get('job-grades')
  @ApiOperation({ summary: 'قائمة الدرجات الوظيفية' })
  jobGrades() {
    return this.lookupsService.jobGrades();
  }

  @Get('users')
  @ApiOperation({ summary: 'قائمة مستخدمي النظام (لربط الموظف بمستخدم)' })
  users() {
    return this.lookupsService.users();
  }

  @Get('warehouses')
  @ApiQuery({ name: 'branchId', required: false })
  @ApiOperation({ summary: 'قائمة المخازن (اختياريًا حسب الفرع)' })
  warehouses(@Query('branchId') branchId?: string) {
    return this.lookupsService.warehouses(branchId);
  }

  @Get('warehouse-types')
  @ApiOperation({ summary: 'قائمة أنواع المخازن' })
  warehouseTypes() {
    return this.lookupsService.warehouseTypes();
  }
}
