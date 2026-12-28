import { Router, type Request, type Response } from 'express';
import { withTenantTx } from '../db/pg.js';
import { authMiddleware } from '../middleware/auth.js';
import {
  ApiError,
  getPgErrorCode,
  getQueryString,
  parseIsoDate,
  type AccountType,
} from '../lib/http.js';
import { log } from '../logger.js';

interface TrialBalanceRow {
  account_id: string;
  code: string;
  name: string;
  account_type: AccountType;
  currency: string;
  debit_minor: string;
  credit_minor: string;
  net_minor: string;
  line_count: string;
}

const router = Router();

router.get('/', authMiddleware, async (req: Request, res: Response): Promise<void> => {
  if (!req.authContext) {
    res.status(401).json({ error: 'unauthorized' });
    return;
  }
  try {
    const asOfRaw = getQueryString(req.query.asOf);
    const asOf = asOfRaw ? parseIsoDate(asOfRaw, 'invalid_as_of_date') : null;
    const { tenantId } = req.authContext;

    const rows = await withTenantTx(tenantId, async (client) => {
      const result = await client.query<TrialBalanceRow>(
        `SELECT
           a.id AS account_id,
           a.code,
           a.name,
           a.account_type,
           a.currency,
           COALESCE(SUM(jl.amount_minor::numeric) FILTER (WHERE jl.amount_minor > 0), 0)::text AS debit_minor,
           COALESCE(ABS(SUM(jl.amount_minor::numeric) FILTER (WHERE jl.amount_minor < 0)), 0)::text AS credit_minor,
           COALESCE(SUM(jl.amount_minor::numeric), 0)::text AS net_minor,
           COUNT(jl.id)::text AS line_count
         FROM accounts a
         LEFT JOIN journal_lines jl
           ON jl.tenant_id = a.tenant_id
          AND jl.account_id = a.id
          AND EXISTS (
            SELECT 1 FROM journal_entries je
            WHERE je.tenant_id = jl.tenant_id
              AND je.id = jl.entry_id
              AND ($1::date IS NULL OR je.entry_date <= $1::date)
          )
         WHERE a.tenant_id = $2
         GROUP BY a.id, a.code, a.name, a.account_type, a.currency
         ORDER BY a.currency ASC, a.code ASC`,
        [asOf, tenantId]
      );
      return result.rows;
    });

    const totals = new Map<string, { debit: bigint; credit: bigint; net: bigint }>();
    const accounts = rows.map((r) => {
      const cur = totals.get(r.currency) ?? { debit: BigInt(0), credit: BigInt(0), net: BigInt(0) };
      totals.set(r.currency, {
        debit: cur.debit + BigInt(r.debit_minor),
        credit: cur.credit + BigInt(r.credit_minor),
        net: cur.net + BigInt(r.net_minor),
      });
      return {
        accountId: r.account_id,
        code: r.code,
        name: r.name,
        accountType: r.account_type,
        currency: r.currency,
        debitMinor: r.debit_minor,
        creditMinor: r.credit_minor,
        netMinor: r.net_minor,
        lineCount: r.line_count,
      };
    });

    const totalsByCurrency = [...totals.entries()].map(([currency, agg]) => ({
      currency,
      debitMinor: agg.debit.toString(),
      creditMinor: agg.credit.toString(),
      netMinor: agg.net.toString(),
      balanced: agg.net === BigInt(0) && agg.debit === agg.credit,
    }));

    res.json({
      asOf,
      allBalanced: totalsByCurrency.every((t) => t.balanced),
      totalsByCurrency,
      accounts,
    });
  } catch (err) {
    if (err instanceof ApiError) {
      res.status(err.status).json({ error: err.code });
      return;
    }
    log('error', 'trial_balance_failed', { code: getPgErrorCode(err) });
    res.status(500).json({ error: 'internal_error' });
  }
});

export default router;