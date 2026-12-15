/**
 * DRAFT   → editable, ZERO stock/accounting effect.
 * POSTED  → immutable; returned goods received back, journal + customer subledger created.
 * REVERSED→ immutable; undone by opposite effects.
 */
export enum SalesReturnStatus {
  DRAFT = 'draft',
  POSTED = 'posted',
  REVERSED = 'reversed',
}

/**
 * Returned manufacturing quantity that was never delivered — what happens to its
 * production order:
 *  STOP     → the order is stopped (shrunk, or cancelled when nothing is left;
 *             a fee already booked to the factory is reduced / reversed);
 *  CONTINUE → the order goes on; the produced item stays in the warehouse as stock.
 */
export enum ReturnManufacturingAction {
  STOP = 'stop',
  CONTINUE = 'continue',
}

/**
 * Why the customer returned the goods (one per return). Null on returns saved
 * before the field existed — reported as "not specified".
 */
export enum SalesReturnReason {
  MANUFACTURING_DEFECT = 'manufacturing_defect',
  WRONG_SIZE = 'wrong_size',
  DELAY = 'delay',
  CHANGED_MIND = 'changed_mind',
  OTHER = 'other',
}

export const SALES_RETURN_REASONS = Object.values(SalesReturnReason);

export const SALES_RETURN_REASON_LABELS: Record<SalesReturnReason, string> = {
  [SalesReturnReason.MANUFACTURING_DEFECT]: 'عيب صناعة',
  [SalesReturnReason.WRONG_SIZE]: 'مقاس غلط',
  [SalesReturnReason.DELAY]: 'تأخير',
  [SalesReturnReason.CHANGED_MIND]: 'العميل غيّر رأيه',
  [SalesReturnReason.OTHER]: 'أخرى',
};

export const SALES_RETURN_STATUS_LABELS: Record<SalesReturnStatus, string> = {
  [SalesReturnStatus.DRAFT]: 'مسودة',
  [SalesReturnStatus.POSTED]: 'مُرحّل',
  [SalesReturnStatus.REVERSED]: 'معكوس',
};

/**
 * How a CASH invoice's return is settled: the money goes back from a treasury / bank
 * (refund, default) or it is taken off what the customer owes (customer_balance —
 * the return is then booked like a credit return). A credit invoice's return always
 * lowers the balance.
 */
export enum SalesReturnSettlement {
  REFUND = 'refund',
  CUSTOMER_BALANCE = 'customer_balance',
}
