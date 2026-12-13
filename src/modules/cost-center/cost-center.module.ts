import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CostCenter } from './entities/cost-center.entity';
import { CostCenterService } from './cost-center.service';
import { CostCenterController } from './cost-center.controller';

@Module({
  imports: [TypeOrmModule.forFeature([CostCenter])],
  controllers: [CostCenterController],
  providers: [CostCenterService],
  exports: [CostCenterService, TypeOrmModule],
})
export class CostCenterModule {}
