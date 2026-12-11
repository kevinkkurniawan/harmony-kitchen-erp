import { Prisma } from '@prisma/client';
import { prisma } from '@/lib/db';

// Konfirmasi Stok audit events (afterdata = ConfirmLog in /api/inventory/stock-confirm)
export const STOCK_CONFIRM_EVENT = 'STOCK_CONFIRM';

/** An item whose last stock check did not match and that nobody has fixed since (Luki, WhatsApp 11 Dec). */
export interface OpenStockMismatch {
  checkedAt: Date;
  checkedBy: string;
  countedQty: number;
  systemQty: number;
  /** counted - system, like an opname difference: -2 = 2 pcs missing on the shelf */
  difference: number;
}

/**
 * Open mismatch per inventory id: the item's latest Konfirmasi Stok was "Tidak Sama" and no opname / sync /
 * matching confirm (every one writes a t_opname row) was posted after it. Shown next to Last Sync.
 */
export async function loadOpenStockMismatches(inventoryIds: number[]): Promise<Map<number, OpenStockMismatch>> {
  const result = new Map<number, OpenStockMismatch>();
  const ids = [...new Set(inventoryIds.filter((id) => Number.isInteger(id) && id > 0))];
  if (ids.length === 0) return result;

  const latest = await prisma.$queryRaw<{ entityid: string; actor: string; actiondate: Date; afterdata: Prisma.JsonValue }[]>(Prisma.sql`
    SELECT DISTINCT ON (entityid) entityid, actor, actiondate, afterdata
    FROM t_auditevent
    WHERE eventtype = ${STOCK_CONFIRM_EVENT} AND entitytype = 'INVENTORY'
      AND entityid IN (${Prisma.join(ids.map(String))})
    ORDER BY entityid, actiondate DESC, id DESC
  `);
  const misses = latest.filter((e) => {
    const d = e.afterdata as { match?: boolean } | null;
    return d && d.match === false;
  });
  if (misses.length === 0) return result;

  const fixes = await prisma.t_opname.groupBy({
    by: ['inventoryid'],
    where: { inventoryid: { in: misses.map((e) => Number(e.entityid)) } },
    _max: { createddate: true },
  });
  const lastFix = new Map(fixes.map((f) => [f.inventoryid, f._max.createddate]));

  for (const e of misses) {
    const id = Number(e.entityid);
    const fixedAt = lastFix.get(id);
    if (fixedAt && fixedAt > e.actiondate) continue;
    const d = e.afterdata as { countedQty?: number; systemQty?: number };
    const countedQty = Number(d.countedQty ?? 0);
    const systemQty = Number(d.systemQty ?? 0);
    result.set(id, { checkedAt: e.actiondate, checkedBy: e.actor, countedQty, systemQty, difference: countedQty - systemQty });
  }
  return result;
}
