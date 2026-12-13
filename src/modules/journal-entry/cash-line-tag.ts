import { EntityManager } from 'typeorm';

/**
 * Puts the cashbook on a document's cash journal line (H1): the general-ledger
 * line then says which treasury / bank the money moved through — the same one
 * the cashbox statement shows — instead of only the GL account (several
 * treasuries can share one account).
 *
 * The line is the one on the cashbook's GL account, on the movement's side
 * (`moneyIn` → debit), for this amount, with no cashbook yet. A line already
 * tagged with this cashbook (set by the posting, or copied by a reversal) is
 * left alone; a line that merges several cashbooks (no amount match) stays
 * untagged rather than wrong. Used by every flow that writes a treasury / bank
 * row next to a system journal entry (cash invoices and returns, vouchers, HR).
 */
export async function tagCashJournalLine(
  manager: EntityManager,
  input: {
    journalEntryId: string | null | undefined;
    treasuryId?: string | null;
    bankAccountId?: string | null;
    amount: number;
    moneyIn: boolean;
  },
): Promise<void> {
  const treasuryId = input.treasuryId || null;
  const bankAccountId = treasuryId ? null : input.bankAccountId || null;
  if (
    !input.journalEntryId ||
    (!treasuryId && !bankAccountId) ||
    !(input.amount > 0)
  )
    return;

  const [box]: { account_id: string }[] = treasuryId
    ? await manager.query('SELECT account_id FROM treasuries WHERE id = ?', [
        treasuryId,
      ])
    : await manager.query('SELECT account_id FROM bank_accounts WHERE id = ?', [
        bankAccountId,
      ]);
  if (!box?.account_id) return;

  const side = input.moneyIn ? 'debit' : 'credit';
  const rows: {
    id: string;
    treasury_id: string | null;
    bank_account_id: string | null;
    amt: string;
  }[] = await manager.query(
    `SELECT id, treasury_id, bank_account_id, ${side} amt FROM journal_entry_lines
      WHERE journal_entry_id = ? AND account_id = ? AND ${side} > 0`,
    [input.journalEntryId, box.account_id],
  );
  const sameAmount = (r: { amt: string }) =>
    Math.abs(Number(r.amt) - input.amount) < 0.005;
  if (
    rows.some(
      (r) =>
        r.treasury_id === treasuryId &&
        r.bank_account_id === bankAccountId &&
        sameAmount(r),
    )
  )
    return;
  const line = rows.find(
    (r) => !r.treasury_id && !r.bank_account_id && sameAmount(r),
  );
  if (!line) return;
  await manager.query(
    'UPDATE journal_entry_lines SET treasury_id = ?, bank_account_id = ? WHERE id = ?',
    [treasuryId, bankAccountId, line.id],
  );
}
