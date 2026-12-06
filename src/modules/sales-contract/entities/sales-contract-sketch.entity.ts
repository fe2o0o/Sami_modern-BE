import { Column, Entity, Index } from 'typeorm';
import { BaseEntity } from '../../../shared/entities/base.entity';

/**
 * The sketch (customised design) of one contract item: the editor's canvas as
 * JSON (re-editable) plus a PNG preview kept in PRIVATE storage
 * (storage/contracts/<contractId>/). One row per item; `revision` counts saves.
 */
@Entity('sales_contract_sketches')
export class SalesContractSketch extends BaseEntity {
  @Index({ unique: true })
  @Column({ type: 'uuid' })
  contractItemId!: string;

  @Index()
  @Column({ type: 'uuid' })
  contractId!: string;

  @Column({ type: 'int', default: 1 })
  revision!: number;

  /** Fabric.js canvas JSON. */
  @Column({ type: 'longtext' })
  canvasJson!: string;

  @Column({ type: 'int', default: 0 })
  width!: number;

  @Column({ type: 'int', default: 0 })
  height!: number;

  /** PNG preview file name inside storage/contracts/<contractId>/. */
  @Column({ type: 'varchar', length: 255, nullable: true })
  previewFile!: string | null;

  @Column({ type: 'uuid', nullable: true })
  createdBy!: string | null;

  @Column({ type: 'uuid', nullable: true })
  updatedBy!: string | null;
}
