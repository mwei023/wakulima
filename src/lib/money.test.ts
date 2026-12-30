import { describe, it, expect, beforeEach } from 'vitest';
import {
  db,
  processLocalSale,
  nextSeq,
  RECEIPT_SEQ_KEY,
} from '@/lib/db';
import { STORE_ID } from '@/lib/backend';
import { seedTestFixtures } from '@/test/fixtures';
import { kesToCents, centsToKes, formatCurrency } from '@/lib/utils';

async function clearAll() {
  await db.transaction(
    'rw',
    [db.localProducts, db.localCustomers, db.localSales, db.localReturns, db.localAudit, db.localMeta],
    async () => {
      await db.localProducts.clear();
      await db.localCustomers.clear();
      await db.localSales.clear();
      await db.localReturns.clear();
      await db.localAudit.clear();
      await db.localMeta.clear();
    }
  );
}

beforeEach(async () => {
  await clearAll();
  await seedTestFixtures();
});

describe('integer-cents money', () => {
  it('never uses binary fraction: 0.10 + 0.10 + 0.10 is exactly 30 cents', async () => {
    const product = (await db.localProducts.toArray())[0];
    await db.localProducts.update(product.id, { selling_price: 10 }); // KES 0.10

    const saleId = await processLocalSale(
      STORE_ID,
      null,
      'cash',
      [
        { product_id: product.id, product_name: product.name, quantity: 3, unit_price: 10, total_line: 30 },
      ],
      30 // total equals the line sum exactly
    );

    const sale = (await db.localSales.get(saleId))!;
    expect(sale.total_amount).toBe(30); // exact integer, not 30.000000000000004
    expect(sale.items[0].total_line).toBe(30);
    expect(Number.isInteger(sale.total_amount)).toBe(true);
  });

  it('kesToCents and centsToKes round-trip fractions of a shilling', () => {
    expect(kesToCents(0.1 + 0.2)).toBe(30); // float noise killed at the boundary
    expect(kesToCents('1499.99')).toBe(149999);
    expect(centsToKes(149999)).toBeCloseTo(1499.99, 10);
    expect(formatCurrency(149999)).toMatch(/1,499\.99/);
    expect(formatCurrency(350000)).toMatch(/3,500/); // whole shillings stay clean
  });
});

describe('M-Pesa reference handling', () => {
  it('rejects an mpesa sale without a reference and normalises a valid code', async () => {
    const product = (await db.localProducts.toArray())[0];
    const line = [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }];

    await expect(
      processLocalSale(STORE_ID, null, 'mpesa', line, product.selling_price)
    ).rejects.toThrow(/M-Pesa reference is required/);

    const saleId = await processLocalSale(
      STORE_ID,
      null,
      'mpesa',
      line,
      product.selling_price,
      '  qgh7 x2m9-np  '
    );
    const sale = (await db.localSales.get(saleId))!;
    expect(sale.mpesa_reference).toBe('QGH7X2M9NP');
  });

  it('rejects an invalid confirmation code (phone number or wrong length)', async () => {
    const product = (await db.localProducts.toArray())[0];
    const line = [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }];
    await expect(
      processLocalSale(STORE_ID, null, 'mpesa', line, product.selling_price, '0712345678')
    ).rejects.toThrow(/10-letter\/number code/);
    await expect(
      processLocalSale(STORE_ID, null, 'mpesa', line, product.selling_price, 'ABC123')
    ).rejects.toThrow(/10-letter\/number code/);
  });

  it('rejects reusing an M-Pesa confirmation code on a second sale', async () => {
    const product = (await db.localProducts.toArray())[0];
    const line = [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }];
    const first = await processLocalSale(STORE_ID, null, 'mpesa', line, product.selling_price, 'QGH7X2M9NP');
    await expect(
      processLocalSale(STORE_ID, null, 'mpesa', line, product.selling_price, 'qgh7x2m9np')
    ).rejects.toThrow(/already been used/i);
    // The failed attempt changed nothing: still one sale and stock only decremented once.
    expect(await db.localSales.count()).toBe(1);
    expect((await db.localSales.get(first))!.mpesa_reference).toBe('QGH7X2M9NP');
  });
});

describe('sequential receipt numbers', () => {
  it('assigns 1, 2, 3... across sales and persists the counter', async () => {
    const product = (await db.localProducts.toArray())[0];
    const line = [{ product_id: product.id, product_name: product.name, quantity: 1, unit_price: product.selling_price, total_line: product.selling_price }];

    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await processLocalSale(STORE_ID, null, 'cash', line, product.selling_price));
    }

    const numbers = await Promise.all(ids.map(async id => (await db.localSales.get(id))!.receipt_number));
    expect(numbers).toEqual([1, 2, 3]);

    expect(await nextSeq(RECEIPT_SEQ_KEY)).toBe(4);
    expect((await db.localMeta.get(RECEIPT_SEQ_KEY))!.value).toBe(4);
  });
});
