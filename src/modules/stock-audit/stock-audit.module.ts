import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SequenceModule } from '../sequence/sequence.module';
import { InventoryAdjustmentModule } from '../inventory-adjustment/inventory-adjustment.module';
import { StockAudit } from './entities/stock-audit.entity';
import { StockAuditBranch } from './entities/stock-audit-branch.entity';
import { StockAuditSheet } from './entities/stock-audit-sheet.entity';
import { StockAuditAssignee } from './entities/stock-audit-assignee.entity';
import { StockAuditLine } from './entities/stock-audit-line.entity';
import { StockAuditEntry } from './entities/stock-audit-entry.entity';
import { StockAuditController } from './stock-audit.controller';
import { StockAuditService } from './stock-audit.service';
import { StockAuditExcelService } from './stock-audit-excel.service';

/** «جرد المخزون» — approved sheets post through the inventory-adjustment engine. */
@Module({
  imports: [
    TypeOrmModule.forFeature([StockAudit, StockAuditBranch, StockAuditSheet, StockAuditAssignee, StockAuditLine, StockAuditEntry]),
    SequenceModule,
    InventoryAdjustmentModule,
  ],
  controllers: [StockAuditController],
  providers: [StockAuditService, StockAuditExcelService],
  exports: [StockAuditService, StockAuditExcelService],
})
export class StockAuditModule {}
