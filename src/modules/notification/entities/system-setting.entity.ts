import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

/** Small server-side key/value store (e.g. the generated Web Push VAPID keys). */
@Entity('system_settings')
export class SystemSetting {
  @PrimaryColumn({ type: 'varchar', length: 80 })
  key!: string;

  @Column({ type: 'text' })
  value!: string;

  @UpdateDateColumn({ type: 'timestamp' })
  updatedAt!: Date;
}
