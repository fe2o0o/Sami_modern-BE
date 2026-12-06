/**
 * Contracts & Custom Orders (عقود التفصيل).
 *
 * A contract is an ADD-ON to a posted sales invoice: it records the approved
 * specification of made-to-order lines. It never changes the invoice, its
 * manufacturing orders, deliveries, returns or any accounting — the invoice
 * stays the financial source of truth.
 */
export enum ContractStatus {
  DRAFT = 'draft',
  PENDING_REVIEW = 'pending_review',
  READY_FOR_SIGNATURE = 'ready_for_signature',
  PENDING_SIGNED_COPY = 'pending_signed_copy',
  PENDING_CONFIRMATION = 'pending_confirmation',
  CONFIRMED = 'confirmed',
  ON_HOLD = 'on_hold',
  CANCELLATION_REQUESTED = 'cancellation_requested',
  CANCELLED = 'cancelled',
}

export const CONTRACT_STATUS_LABELS: Record<ContractStatus, string> = {
  [ContractStatus.DRAFT]: 'مسودة',
  [ContractStatus.PENDING_REVIEW]: 'بانتظار المراجعة',
  [ContractStatus.READY_FOR_SIGNATURE]: 'جاهز للتوقيع',
  [ContractStatus.PENDING_SIGNED_COPY]: 'بانتظار النسخة الموقّعة',
  [ContractStatus.PENDING_CONFIRMATION]: 'بانتظار التأكيد',
  [ContractStatus.CONFIRMED]: 'مؤكَّد',
  [ContractStatus.ON_HOLD]: 'معلّق',
  [ContractStatus.CANCELLATION_REQUESTED]: 'طلب إلغاء',
  [ContractStatus.CANCELLED]: 'ملغى',
};

/** Statuses whose specification can still be edited in place. */
export const EDITABLE_STATUSES: ContractStatus[] = [ContractStatus.DRAFT];

export enum SpecFieldType {
  TEXT = 'text',
  TEXTAREA = 'textarea',
  NUMBER = 'number',
  SELECT = 'select',
  MULTISELECT = 'multiselect',
  CHECKBOX = 'checkbox',
  COLOR = 'color',
  FILE = 'file',
}

export enum SpecVersionStatus {
  DRAFT = 'draft',
  APPROVED = 'approved',
  SUPERSEDED = 'superseded',
}

export enum ContractEventAction {
  CREATED = 'created',
  UPDATED = 'updated',
  SPEC_SAVED = 'spec_saved',
  DESIGN_SAVED = 'design_saved',
  SKETCH_SAVED = 'sketch_saved',
  CONFIRMED = 'confirmed',
  REOPENED = 'reopened',
  PRINTED = 'printed',
  CANCELLED = 'cancelled',
}

/** How an item is made: as the product's own images, or a customised design drawn in the sketch editor. */
export enum ContractDesignMode {
  STANDARD = 'standard',
  CUSTOM = 'custom',
}
