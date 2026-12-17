'use client';

import React, { useRef, useState } from 'react';
import { X } from 'lucide-react';
import { LegacyButton, LegacyGrid, fmtN0, lx, type LegacyColumn } from '@/components/legacy';
import type { PriceChange, PriceField, PriceImportSkip } from '@/lib/price-import';

/**
 * "Import Harga" of Master Barang (Loki, 16 Dec): read back an edited "Export Data" file, preview the price
 * changes, then save them. Items are found by No. Barang (else Barcode); only the price columns are read:
 * Harga Retail, Grosir 1-3 and, for users who may see it, Harga Beli. Other columns in the file are ignored.
 */

// Export Data header -> import field
const KEY_HEADERS: Record<string, 'inventoryNo' | 'barcode'> = { 'no. barang': 'inventoryNo', barcode: 'barcode' };
const PRICE_HEADERS: Record<string, PriceField> = {
  'harga retail': 'price', 'grosir 1': 'grosir1', 'grosir 2': 'grosir2', 'grosir 3': 'grosir3', 'harga beli': 'priceBuy',
};
const PRICE_CAPTIONS: Record<PriceField, string> = {
  price: 'Harga Retail', grosir1: 'Grosir 1', grosir2: 'Grosir 2', grosir3: 'Grosir 3', priceBuy: 'Harga Beli',
};

interface Preview {
  fileName: string;
  rows: Record<string, unknown>[];
  changes: PriceChange[];
  skipped: PriceImportSkip[];
  unchanged: number;
}

const headerKey = (v: unknown) => String(v ?? '').trim().toLowerCase().replace(/\s+/g, ' ');

/** File rows -> import rows; throws a readable message when the file is not an Export Data file */
async function readPriceFile(file: File): Promise<Record<string, unknown>[]> {
  const XLSX = await import('xlsx');
  const workbook = XLSX.read(await file.arrayBuffer(), { type: 'array' });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new Error('File kosong.');
  const grid = XLSX.utils.sheet_to_json<unknown[]>(sheet, { header: 1, raw: true, defval: '' });

  // The header row is the first one (of the first 10) that names a key column
  const headerRow = grid.slice(0, 10).findIndex((r) => r.some((c) => KEY_HEADERS[headerKey(c)]));
  if (headerRow < 0) throw new Error('Kolom "No. Barang" / "Barcode" tidak ditemukan. Gunakan file dari Export Data.');
  const map = new Map<number, string>();
  grid[headerRow].forEach((c, i) => {
    const field = KEY_HEADERS[headerKey(c)] ?? PRICE_HEADERS[headerKey(c)];
    if (field && ![...map.values()].includes(field)) map.set(i, field);
  });
  if (![...map.values()].some((f) => f in PRICE_CAPTIONS)) throw new Error('Tidak ada kolom harga (Harga Retail / Grosir 1-3) di file.');

  return grid.slice(headerRow + 1).map((r, idx) => {
    const row: Record<string, unknown> = { line: headerRow + idx + 2 };
    map.forEach((field, i) => {
      const v = r[i];
      row[field] = field === 'inventoryNo' || field === 'barcode' ? String(v ?? '').trim() : v === '' ? null : v;
    });
    return row;
  }).filter((r) => r.inventoryNo || r.barcode);
}

export default function PriceImportDialog({ isDark, onClose, onSaved }: { isDark: boolean; onClose: () => void; onSaved: (count: number) => void }) {
  const c = lx(isDark);
  const fileRef = useRef<HTMLInputElement>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState<'reading' | 'saving' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const post = async (rows: Record<string, unknown>[], apply: boolean) => {
    const json = await fetch('/api/inventory/price-import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rows, apply }),
    }).then((r) => r.json());
    if (!json.success) throw new Error(typeof json.error === 'string' ? json.error : json.error?.message || 'Gagal memproses file');
    return json.data as { changes: PriceChange[]; skipped: PriceImportSkip[]; unchanged: number };
  };

  const handleFile = async (file: File | undefined) => {
    if (!file) return;
    setError(null);
    setPreview(null);
    setBusy('reading');
    try {
      const rows = await readPriceFile(file);
      if (rows.length === 0) throw new Error('Tidak ada baris barang di file.');
      const result = await post(rows, false);
      setPreview({ fileName: file.name, rows, ...result });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = '';
    }
  };

  const handleSave = async () => {
    if (!preview || preview.changes.length === 0) return;
    setBusy('saving');
    setError(null);
    try {
      const result = await post(preview.rows, true);
      onSaved(result.changes.length);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(null);
    }
  };

  // One column per price field that changes somewhere: "lama -> baru"
  const changedFields = (Object.keys(PRICE_CAPTIONS) as PriceField[]).filter((f) => preview?.changes.some((ch) => f in ch.after));
  const changeColumns: LegacyColumn<PriceChange>[] = [
    { key: 'line', caption: 'Baris', align: 'right', width: 48, render: (r) => String(r.line) },
    { key: 'inventoryNo', caption: 'No. Barang' },
    { key: 'inventoryName', caption: 'Nama', render: (r) => <span className="inline-block min-w-40 whitespace-normal">{r.inventoryName}</span> },
    ...changedFields.map((f): LegacyColumn<PriceChange> => ({
      key: f, caption: PRICE_CAPTIONS[f], align: 'right',
      render: (r) => (f in r.after
        ? <span><span className={c.muted}>{fmtN0(r.before[f])}</span> → <b>{fmtN0(r.after[f])}</b></span>
        : ''),
    })),
  ];
  const skipColumns: LegacyColumn<PriceImportSkip>[] = [
    { key: 'line', caption: 'Baris', align: 'right', width: 48, render: (r) => String(r.line) },
    { key: 'key', caption: 'Kode' },
    { key: 'reason', caption: 'Keterangan' },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50" onClick={busy ? undefined : onClose}>
      <div
        role="dialog"
        aria-label="Import Harga"
        onClick={(e) => e.stopPropagation()}
        className={`w-full max-w-5xl max-h-[90vh] flex flex-col border rounded shadow-2xl text-xs ${c.panel} ${isDark ? 'text-slate-100' : 'text-slate-900'}`}
      >
        <div className={`px-3 py-1.5 border-b flex items-center justify-between font-bold text-[13px] ${c.bar}`}>
          <span>Import Harga</span>
          <button type="button" onClick={onClose} disabled={!!busy} title="Close" className="p-0.5 rounded hover:bg-rose-600 hover:text-white cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="flex-1 min-h-0 flex flex-col p-2 gap-2 overflow-hidden">
          <div className={c.muted}>
            Pakai file dari <b>Export Data</b>, ubah kolom Harga Retail / Grosir 1-3 di Excel, lalu pilih file di sini.
            Barang dicari dari No. Barang (atau Barcode). Sel harga yang dikosongkan tidak diubah.
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={fileRef}
              type="file"
              accept=".xlsx,.xls,.csv"
              aria-label="File harga"
              disabled={!!busy}
              onChange={(e) => handleFile(e.target.files?.[0])}
              className="text-xs"
            />
            {busy === 'reading' && <span className={c.muted}>Membaca file...</span>}
          </div>
          {error && <div className="text-rose-600 font-semibold">{error}</div>}

          {preview && (
            <>
              <div>
                <b>{preview.fileName}</b>: {fmtN0(preview.changes.length)} barang berubah harga, {fmtN0(preview.unchanged)} sama,{' '}
                {fmtN0(preview.skipped.length)} dilewati.
              </div>
              <div className="flex-1 min-h-[200px] flex flex-col">
                <LegacyGrid
                  isDark={isDark}
                  columns={changeColumns}
                  rows={preview.changes}
                  rowKey={(r) => r.id}
                  emptyText="Tidak ada harga yang berubah."
                />
              </div>
              {preview.skipped.length > 0 && (
                <div className="h-32 shrink-0 flex flex-col">
                  <LegacyGrid isDark={isDark} columns={skipColumns} rows={preview.skipped} rowKey={(r) => `${r.line}-${r.key}`} />
                </div>
              )}
            </>
          )}

          <div className="flex items-center justify-end gap-2">
            <LegacyButton
              isDark={isDark}
              variant="primary"
              disabled={!preview || preview.changes.length === 0 || !!busy}
              onClick={handleSave}
            >
              {busy === 'saving' ? 'Menyimpan...' : `Simpan ${preview ? fmtN0(preview.changes.length) : ''} Harga`}
            </LegacyButton>
            <LegacyButton isDark={isDark} onClick={onClose} disabled={!!busy}>Batal</LegacyButton>
          </div>
        </div>
      </div>
    </div>
  );
}
