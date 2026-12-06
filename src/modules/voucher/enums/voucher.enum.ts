/**
 * A voucher records cash movement against a party:
 * RECEIPT → money IN from a customer (settles a receivable).
 * PAYMENT → money OUT to a supplier (settles a payable).
 */
export enum VoucherType {
  RECEIPT = 'receipt',
  PAYMENT = 'payment',
}

/**
 * How the money moves — through a cash treasury or a bank account, or DIRECT:
 * the customer paid the supplier straight away (no treasury/bank). A DIRECT
 * voucher is a receipt for the customer AND a payment for the supplier.
 */
export enum VoucherPaymentMethod {
  TREASURY = 'treasury',
  BANK = 'bank',
  DIRECT = 'direct',
}

/**
 * Who/what the cash moves against (any party on either voucher type):
 * CUSTOMER → a customer subledger (receipt = collection, payment = refund to them).
 * SUPPLIER → a supplier subledger (payment = settlement, receipt = refund from them).
 * ACCOUNT  → a GL account directly (e.g. an expense like electricity/commissions,
 *            or other income) — no party subledger movement.
 */
export enum VoucherPartyType {
  CUSTOMER = 'customer',
  SUPPLIER = 'supplier',
  ACCOUNT = 'account',
}

/**
 * DRAFT   → editable, ZERO accounting/subledger effect.
 * POSTED  → immutable; journal + party subledger + treasury/bank subledger created.
 * REVERSED→ immutable; undone by opposite effects (history kept).
 */
export enum VoucherStatus {
  DRAFT = 'draft',
  POSTED = 'posted',
  REVERSED = 'reversed',
}

export const VOUCHER_TYPE_LABELS: Record<VoucherType, string> = {
  [VoucherType.RECEIPT]: 'سند قبض',
  [VoucherType.PAYMENT]: 'سند صرف',
};

export const VOUCHER_PAYMENT_METHOD_LABELS: Record<VoucherPaymentMethod, string> = {
  [VoucherPaymentMethod.TREASURY]: 'خزينة',
  [VoucherPaymentMethod.BANK]: 'بنك',
  [VoucherPaymentMethod.DIRECT]: 'تحويل مباشر (عميل ← مورّد)',
};

export const VOUCHER_STATUS_LABELS: Record<VoucherStatus, string> = {
  [VoucherStatus.DRAFT]: 'مسودة',
  [VoucherStatus.POSTED]: 'مُرحّل',
  [VoucherStatus.REVERSED]: 'معكوس',
};
