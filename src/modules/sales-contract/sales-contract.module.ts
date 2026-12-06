import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { SequenceModule } from '../sequence/sequence.module';
import { SalesContract } from './entities/sales-contract.entity';
import { SalesContractItem } from './entities/sales-contract-item.entity';
import { SalesContractItemVersion } from './entities/sales-contract-item-version.entity';
import { SalesContractEvent } from './entities/sales-contract-event.entity';
import { SpecTemplate } from './entities/spec-template.entity';
import { SalesContractSketch } from './entities/sales-contract-sketch.entity';
import { SpecTemplateField } from './entities/spec-template-field.entity';
import { SalesContractController } from './sales-contract.controller';
import { SalesContractService } from './sales-contract.service';

/** Contracts & Custom Orders — an add-on that reads (never changes) sales / manufacturing. */
@Module({
  imports: [
    TypeOrmModule.forFeature([SalesContract, SalesContractItem, SalesContractItemVersion, SalesContractEvent, SalesContractSketch, SpecTemplate, SpecTemplateField]),
    SequenceModule,
  ],
  controllers: [SalesContractController],
  providers: [SalesContractService],
  exports: [SalesContractService],
})
export class SalesContractModule {}
