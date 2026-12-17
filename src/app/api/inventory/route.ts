import { Prisma } from '@prisma/client';
import { NextResponse } from 'next/server';
import { prisma } from '@/lib/db';
import { getPaginationParams, createPaginatedResponse } from '@/lib/pagination';
import { getCurrentUser } from '@/lib/session';
import { canUserViewHpp, requireCapability } from '@/lib/capabilities';
import { normalizeInventoryName, validateInventoryName } from '@/lib/inventory-name';
import { parseColumnFilters, buildInventorySearchConditions } from '@/lib/column-filter';
import { apiError, apiSuccess } from '@/lib/api-response';
import { generateItemBarcode } from '@/lib/barcode';
import { loadOpenStockMismatches } from '@/lib/stock-confirm';

export async function GET(req: Request) {
  try {
    const user = await getCurrentUser();
    const mayViewHpp = canUserViewHpp(user);

    const { searchParams } = new URL(req.url);
    const paginationParams = getPaginationParams(req, 100, 5000);
    
    // Strict column filters
    const { where: columnWhere } = parseColumnFilters(searchParams, {
      whitelist: ['inventoryno', 'barcode', 'inventorybrandid', 'inventorycategoryid', 'inventoryproductid', 'uomid', 'wholesalecategoryid', 'isactive'],
      exactMatchFields: ['inventoryno', 'barcode'],
      numberFields: ['inventorybrandid', 'inventorycategoryid', 'inventoryproductid', 'uomid', 'wholesalecategoryid'],
      booleanFields: ['isactive'],
    });

    const where: any = { ...columnWhere };

    // Global search (tokenized) + per-column f_* filters
    const query = (searchParams.get('q') || '').trim();
    const searchConditions = buildInventorySearchConditions(searchParams);
    if (searchConditions.length > 0) where.AND = searchConditions;

    // Legacy / quick filters
    const minusStock = searchParams.get('minusStock') === 'true';
    const status = searchParams.get('status');
    const onlyActive = searchParams.get('onlyActive') === 'true';
    const warehouseId = searchParams.get('warehouseId');

    if (minusStock) where.stokupdate = { lt: 0 };
    if (status === 'active' || (onlyActive && status !== 'all' && status !== 'inactive')) {
      where.isactive = true;
    } else if (status === 'inactive') {
      where.isactive = false;
    }

    if (warehouseId && warehouseId !== 'ALL') {
      const whNum = Number(warehouseId);
      if (!isNaN(whNum)) {
        const whRows = await prisma.$queryRawUnsafe<any[]>(
          `SELECT DISTINCT inventoryid FROM public.s_stockinventory WHERE whcode = ${whNum} AND inventoryid IS NOT NULL`
        );
        const whIds = whRows.map((r) => BigInt(r.inventoryid));
        where.id = { in: whIds };
      }
    }

    // Optional server-side sort (paged screens sort the whole result, not one page); id keeps pages stable
    const SORTABLE: Record<string, string> = {
      inventoryNo: 'inventoryno', barcode: 'barcode', inventoryName: 'inventoryname', description: 'description',
      price: 'price', grosir1: 'grosir1', grosir2: 'grosir2', grosir3: 'grosir3', stokAkhir: 'stokupdate',
      uomName: 'uomname', id: 'id', promoBundle: 'promobundle',
      ...(mayViewHpp ? { hpp: 'hpp' } : {}),
    };
    const sortCol = SORTABLE[searchParams.get('sort') || ''];
    const sortDir: Prisma.SortOrder = searchParams.get('order') === 'desc' ? 'desc' : 'asc';
    const orderBy: Prisma.m_inventoryOrderByWithRelationInput[] = [];
    // sort=id&order=desc = newest items first (Master Barang default, client doc)
    if (sortCol === 'id') orderBy.push({ id: sortDir });
    else if (sortCol === 'uomname') orderBy.push({ m_uom: { uomname: sortDir } });
    else if (sortCol) orderBy.push({ [sortCol]: { sort: sortDir, nulls: 'last' } });
    if (sortCol !== 'id') orderBy.push({ id: 'asc' });

    // Optional grid footer totals over ALL matching rows (Master Barang: Stok, Total H.Stok, Total H.Jual).
    // Prisma cannot SUM a product (stok * price), and rebuilding these filters in raw SQL would duplicate the
    // Prisma filter translation (incl. its LIKE escaping); so one query reads the three int columns with the same
    // `where` and sums them here. Only sent when asked (totals=true), and the client asks only on a filter change.
    const wantTotals = searchParams.get('totals') === 'true';
    const totalsPromise = wantTotals
      ? prisma.m_inventory.findMany({
          where,
          select: { stokupdate: true, price: true, ...(mayViewHpp ? { pricebuy: true } : {}) },
        })
      : null;

    const [total, items, totalRows] = await Promise.all([
      prisma.m_inventory.count({ where }),
      prisma.m_inventory.findMany({ 
        where, 
        orderBy, 
        skip: paginationParams.skip, 
        take: paginationParams.limit,
        include: {
          m_brand: true,
          m_uom: true,
        }
      }),
      totalsPromise,
    ]);

    // Scanner support: an exact barcode / SKU hit always comes first
    if (query) {
      const exactQ = query.toLowerCase();
      const exactIdx = items.findIndex((i: any) =>
        (i.barcode || '').trim().toLowerCase() === exactQ || (i.inventoryno || '').trim().toLowerCase() === exactQ
      );
      if (exactIdx > 0) items.unshift(...items.splice(exactIdx, 1));
    }

    // Only load the lookup rows these items actually reference
    const uniqueIds = (values: any[]) => [...new Set(values.filter((v) => v !== null && v !== undefined))];
    const [categories, productTypes, wholesaleCategories] = await Promise.all([
      prisma.m_category.findMany({ where: { id: { in: uniqueIds(items.map((i: any) => i.inventorycategoryid)) } } }),
      prisma.m_product.findMany({ where: { id: { in: uniqueIds(items.map((i: any) => i.inventoryproductid)) } } }),
      prisma.m_wholesalecategory.findMany({ where: { id: { in: uniqueIds(items.map((i: any) => i.wholesalecategoryid)) } } }),
    ]);
    
    const categoryMap = new Map(categories.map((c: any) => [Number(c.id), c.categoryname]));
    const productTypeMap = new Map(productTypes.map((p: any) => [Number(p.id), p.productname]));
    const wholesaleMap = new Map(wholesaleCategories.map((wc: any) => [wc.id, wc]));

    // Inventory Stock (stockCheck=true): open "Tidak Sama" from Konfirmasi Stok, shown next to Last Sync.
    // Admins only (Luki + Siti, WhatsApp 11 Dec); staff count blind in Konfirmasi Stok.
    const mismatches = searchParams.get('stockCheck') === 'true' && user?.userLevel === 'Admin'
      ? await loadOpenStockMismatches(items.map((i) => Number(i.id)))
      : null;

    const mapped = items.map((i: any) => {
      // stokupdate is the running balance kept by sales / receiving / opname.
      // s_stockinventory is a one-off legacy snapshot that is never updated, so it is not used for stock.
      const liveStock = Number(i.stokupdate ?? 0);
      const wc = i.wholesalecategoryid ? wholesaleMap.get(i.wholesalecategoryid) : null;
      
      return {
        id: String(i.id),
        barcode: i.barcode || i.inventoryno,
        // `barcode` falls back to the No. Barang for scan / print; editors need the stored value (empty stays empty)
        rawBarcode: i.barcode ?? '',
        inventoryNo: i.inventoryno,
        inventory_no: i.inventoryno,
        inventoryName: i.inventoryname,
        inventory_name: i.inventoryname,
        inventoryBrandId: i.inventorybrandid ? Number(i.inventorybrandid) : null,
        brandName: i.m_brand?.brandname || 'General',
        brand_name: i.m_brand?.brandname || 'General',
        inventoryCategoryId: i.inventorycategoryid,
        categoryName: categoryMap.get(i.inventorycategoryid) || 'General',
        category_name: categoryMap.get(i.inventorycategoryid) || 'General',
        inventoryProductId: i.inventoryproductid,
        productName: productTypeMap.get(i.inventoryproductid) || 'General',
        product_name: productTypeMap.get(i.inventoryproductid) || 'General',
        uoMId: i.uomid ? Number(i.uomid) : null,
        uomName: i.m_uom?.uomname || 'Pcs',
        uom_name: i.m_uom?.uomname || 'Pcs',
        minStock: Number(i.minstock || 0),
        maxStock: Number(i.maxstock || 0),
        kodeHarga: i.kodeharga || '',
        description: i.description || '',
        hpp: mayViewHpp ? Number(i.hpp || 0) : 0,
        price: Number(i.price || 0),
        priceBuy: mayViewHpp ? Number(i.pricebuy || 0) : 0,
        grosir1: i.grosir1 ? Number(i.grosir1) : null,
        grosir2: i.grosir2 ? Number(i.grosir2) : null,
        grosir3: i.grosir3 ? Number(i.grosir3) : null,
        promoBundle: Number(i.promobundle || 0),
        wholesaleCategoryId: i.wholesalecategoryid ? Number(i.wholesalecategoryid) : null,
        wholesaleCategoryName: wc ? wc.name : undefined,
        wholesaleCategory: wc ? {
          id: wc.id,
          code: wc.code,
          name: wc.name,
          tier1_minqty: wc.tier1_minqty,
          tier2_minqty: wc.tier2_minqty,
          tier3_minqty: wc.tier3_minqty,
        } : null,
        stock: liveStock,
        stokAwal: Number(i.stokawal || 0),
        stokAkhir: liveStock,
        // Last opname / sync date (legacy "Last Sync" column)
        syncDate: i.syncdate ?? null,
        ...(mismatches ? { stockCheck: mismatches.get(Number(i.id)) ?? null } : {}),
        isActive: Boolean(i.isactive ?? true),
        is_active: Boolean(i.isactive ?? true),
        createdAt: i.createddate,
        created_at: i.createddate,
      };
    });

    // Total H.Stok uses the purchase price, so it is 0 for users without HPP rights (like priceBuy above)
    let totals: { stock: number; stockValue: number; retailValue: number } | undefined;
    if (totalRows) {
      totals = { stock: 0, stockValue: 0, retailValue: 0 };
      for (const r of totalRows as { stokupdate: number | null; price: number | null; pricebuy?: number | null }[]) {
        const stock = Number(r.stokupdate ?? 0);
        totals.stock += stock;
        totals.retailValue += stock * Number(r.price ?? 0);
        if (mayViewHpp) totals.stockValue += stock * Number(r.pricebuy ?? 0);
      }
    }

    return createPaginatedResponse(mapped, total, paginationParams, totals ? { totals } : {});
  } catch (error: any) {
    return apiError('INTERNAL_ERROR', error.message, 500);
  }
}

export async function POST(req: Request) {
  try {
    const auth = await requireCapability('INVENTORY_EDIT');
    if ('errorResponse' in auth) return auth.errorResponse;

    const user = auth.user;
    const mayViewHpp = canUserViewHpp(user);

    const body = await req.json();
    const nameError = validateInventoryName(body.inventoryName || body.inventory_name);
    if (nameError) return apiError('VALIDATION_ERROR', nameError, 400);

    if (!mayViewHpp && body.hpp !== undefined && Number(body.hpp) > 0) {
      return apiError('FORBIDDEN', 'Anda tidak memiliki hak akses untuk mengubah HPP.', 403);
    }

    const data = {
      inventoryno: body.inventoryNo || body.inventory_no || '',
      inventoryname: normalizeInventoryName(body.inventoryName || body.inventory_name),
      barcode: body.barcode || body.inventoryNo || body.inventory_no || '',
      // Master Barang no longer asks Merk / Kategori: an item without them stays empty (like most items), not id 1
      inventorybrandid: body.inventoryBrandId ? Number(body.inventoryBrandId) : null,
      inventorycategoryid: body.inventoryCategoryId ? Number(body.inventoryCategoryId) : null,
      inventoryproductid: body.inventoryProductId ? Number(body.inventoryProductId) : 1,
      uomid: body.uoMId ? Number(body.uoMId) : 1,
      minstock: Number(body.minStock) || 0,
      maxstock: Number(body.maxStock) || 0,
      kodeharga: typeof body.kodeHarga === 'string' ? body.kodeHarga.trim() : '',
      description: body.description || '',
      // HPP is set by Penerimaan Barang dengan harga only (old app: not on the item form)
      hpp: 0,
      price: Number(body.price) || 0,
      pricebuy: mayViewHpp ? (Number(body.priceBuy) || 0) : 0,
      grosir1: body.grosir1 ? Number(body.grosir1) : null,
      grosir2: body.grosir2 ? Number(body.grosir2) : null,
      grosir3: body.grosir3 ? Number(body.grosir3) : null,
      wholesalecategoryid: body.wholesaleCategoryId ? Number(body.wholesaleCategoryId) : (body.wholesalecategoryid ? Number(body.wholesalecategoryid) : null),
      promobundle: Number(body.promoBundle) || 0,
      isactive: body.isActive !== undefined ? Boolean(body.isActive) : true,
      stokawal: Number(body.stokAwal) || 0,
      stokupdate: Number(body.stokAwal) || 0,
    };

    // A form-generated barcode that some item already has gets a fresh one (rare, but a scan must hit one item)
    if (body.barcodeAuto && data.barcode) {
      for (let i = 0; i < 5 && (await prisma.m_inventory.findFirst({ where: { barcode: data.barcode }, select: { id: true } })); i++) {
        data.barcode = generateItemBarcode();
      }
    }

    const created = await prisma.m_inventory.create({ data });
    return apiSuccess(created, 'Barang berhasil ditambahkan.', 201);
  } catch (error: any) {
    console.error('Create error:', error);
    return apiError('INTERNAL_ERROR', error.message || 'Gagal menambahkan barang', 500);
  }
}
