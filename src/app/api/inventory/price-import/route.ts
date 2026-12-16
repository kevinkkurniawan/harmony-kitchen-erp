import { prisma } from '@/lib/db';
import { canUserViewHpp, requireCapability } from '@/lib/capabilities';
import { apiError, apiSuccess } from '@/lib/api-response';
import { recordAuditEvent } from '@/lib/audit-event';
import { PRICE_FIELDS, type PriceChange, type PriceField, type PriceImportSkip } from '@/lib/price-import';

/**
 * Ganti harga via impor (Loki, 16 Dec): the Master Barang "Export Data" file, edited and read back.
 * POST { rows, apply }: rows carry the item keys (No. Barang / Barcode) and the price columns found in the file.
 * apply=false only compares (preview); apply=true writes the changed prices and returns the same summary.
 * A price column left out of the file, or a blank cell, keeps the stored price.
 */

const DB_COLUMN: Record<PriceField, 'price' | 'grosir1' | 'grosir2' | 'grosir3' | 'pricebuy'> = {
  price: 'price', grosir1: 'grosir1', grosir2: 'grosir2', grosir3: 'grosir3', priceBuy: 'pricebuy',
};
const MAX_ROWS = 20000;

interface ImportRow {
  line: number;
  inventoryNo?: string;
  barcode?: string;
  price?: number | null;
  grosir1?: number | null;
  grosir2?: number | null;
  grosir3?: number | null;
  priceBuy?: number | null;
}

const clean = (v: unknown) => (v === undefined || v === null ? '' : String(v).trim());

/** A price cell: a whole, non-negative rupiah amount; null = blank cell (keep the stored price). */
function parsePrice(v: unknown): number | null | 'invalid' {
  if (v === undefined || v === null || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[.\s]/g, '').replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) return 'invalid';
  return Math.round(n);
}

export async function POST(req: Request) {
  try {
    const auth = await requireCapability('INVENTORY_EDIT');
    if ('errorResponse' in auth) return auth.errorResponse;
    const mayViewHpp = canUserViewHpp(auth.user);

    const body = await req.json();
    const rows: ImportRow[] = Array.isArray(body?.rows) ? body.rows : [];
    const apply = body?.apply === true;
    if (rows.length === 0) return apiError('VALIDATION_ERROR', 'File tidak berisi baris barang.', 400);
    if (rows.length > MAX_ROWS) return apiError('VALIDATION_ERROR', `Maksimal ${MAX_ROWS} baris per impor.`, 400);

    // Harga Beli is a purchase price: only users who may see HPP can import it
    const fields = PRICE_FIELDS.filter((f) => f !== 'priceBuy' || mayViewHpp);

    const keysNo = [...new Set(rows.map((r) => clean(r.inventoryNo)).filter(Boolean))];
    const keysBarcode = [...new Set(rows.map((r) => clean(r.barcode)).filter(Boolean))];
    const items = await prisma.m_inventory.findMany({
      where: { OR: [{ inventoryno: { in: keysNo } }, { barcode: { in: keysBarcode } }, { inventoryno: { in: keysBarcode } }] },
      select: { id: true, inventoryno: true, barcode: true, inventoryname: true, price: true, grosir1: true, grosir2: true, grosir3: true, pricebuy: true },
    });

    const byNo = new Map<string, typeof items>();
    const byBarcode = new Map<string, typeof items>();
    for (const it of items) {
      const no = clean(it.inventoryno);
      const bc = clean(it.barcode);
      if (no) byNo.set(no, [...(byNo.get(no) ?? []), it]);
      if (bc) byBarcode.set(bc, [...(byBarcode.get(bc) ?? []), it]);
    }

    const changes: PriceChange[] = [];
    const skipped: PriceImportSkip[] = [];
    const seen = new Set<string>();
    let unchanged = 0;

    for (const row of rows) {
      const no = clean(row.inventoryNo);
      const bc = clean(row.barcode);
      const key = no || bc;
      if (!key) continue; // blank line
      // No. Barang first; the export's Barcode column falls back to the No. Barang when an item has no barcode
      let matches = no ? byNo.get(no) ?? [] : [];
      if (matches.length === 0 && bc) matches = byBarcode.get(bc) ?? byNo.get(bc) ?? [];
      if (matches.length === 0) { skipped.push({ line: row.line, key, reason: 'Barang tidak ditemukan' }); continue; }
      if (matches.length > 1) { skipped.push({ line: row.line, key, reason: `${matches.length} barang memakai kode yang sama` }); continue; }
      const item = matches[0];
      const id = String(item.id);
      if (seen.has(id)) { skipped.push({ line: row.line, key, reason: 'Barang muncul lebih dari sekali di file' }); continue; }
      seen.add(id);

      const before: PriceChange['before'] = {};
      const after: PriceChange['after'] = {};
      let invalid = false;
      for (const f of fields) {
        const next = parsePrice(row[f]);
        if (next === 'invalid') { invalid = true; break; }
        if (next === null) continue;
        const current = Number(item[DB_COLUMN[f]] || 0);
        if (current !== next) { before[f] = current; after[f] = next; }
      }
      if (invalid) { skipped.push({ line: row.line, key, reason: 'Harga tidak valid' }); continue; }
      if (Object.keys(after).length === 0) { unchanged++; continue; }
      changes.push({
        id, line: row.line, inventoryNo: clean(item.inventoryno), barcode: clean(item.barcode),
        inventoryName: clean(item.inventoryname), before, after,
      });
    }

    if (apply && changes.length > 0) {
      const actor = auth.user.username || 'system';
      const now = new Date();
      // Chunks keep each transaction short on a large price list
      for (let i = 0; i < changes.length; i += 200) {
        const chunk = changes.slice(i, i + 200);
        await prisma.$transaction(async (tx) => {
          for (const ch of chunk) {
            const data: Record<string, unknown> = { modifieduser: actor, modifieddate: now };
            for (const [f, v] of Object.entries(ch.after) as [PriceField, number][]) {
              // Grosir 0 is stored as empty, like the item form
              data[DB_COLUMN[f]] = f.startsWith('grosir') && v === 0 ? null : v;
            }
            await tx.m_inventory.update({ where: { id: BigInt(ch.id) }, data });
          }
          await recordAuditEvent({
            eventType: 'INVENTORY_PRICE_IMPORT',
            entityType: 'm_inventory',
            entityId: chunk.map((c) => c.id).join(','),
            actor,
            beforeData: chunk.map((c) => ({ id: c.id, ...c.before })),
            afterData: chunk.map((c) => ({ id: c.id, ...c.after })),
          }, tx);
        }, { timeout: 60000 });
      }
    }

    return apiSuccess(
      { changes, skipped, unchanged, applied: apply },
      apply ? `${changes.length} harga barang berhasil diperbarui.` : 'Pratinjau impor harga.',
    );
  } catch (error: unknown) {
    console.error('Price import error:', error);
    return apiError('INTERNAL_ERROR', error instanceof Error ? error.message : 'Gagal mengimpor harga', 500);
  }
}
