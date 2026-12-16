/** Shared shapes of POST /api/inventory/price-import (Master Barang "Import Harga"). */

export const PRICE_FIELDS = ['price', 'grosir1', 'grosir2', 'grosir3', 'priceBuy'] as const;
export type PriceField = (typeof PRICE_FIELDS)[number];

/** One item whose prices differ from the file: only the changed fields are listed */
export interface PriceChange {
  id: string;
  line: number;
  inventoryNo: string;
  barcode: string;
  inventoryName: string;
  before: Partial<Record<PriceField, number>>;
  after: Partial<Record<PriceField, number>>;
}

/** A file row that was not imported, with the reason shown to the user */
export interface PriceImportSkip {
  line: number;
  key: string;
  reason: string;
}
