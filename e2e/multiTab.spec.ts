import { test, expect } from '@playwright/test';
import { installTestHooks, openApp, seedProductViaUi, posProductCard } from './helpers';

// Two tabs on the same device share one IndexedDB. A sale in tab A must
// update tab B's stock badge (and everything else reading the store) without
// a reload — liveQuery pushes the change across tabs.
test('a sale in one tab updates stock in another tab', async ({ browser }) => {
  const context = await browser.newContext();
  await installTestHooks(context);
  const tabA = await context.newPage();
  await openApp(tabA);
  await seedProductViaUi(tabA);

  // Tab B opened after the product exists loads the same IndexedDB.
  const tabB = await context.newPage();
  await tabB.goto('/');

  const productCard = posProductCard(tabA);
  await expect(productCard).toBeVisible({ timeout: 15000 });
  await expect(posProductCard(tabB)).toBeVisible({ timeout: 15000 });

  // Grab the starting stock from tab A's badge ("N bags").
  const badgeA = posProductCard(tabA).getByText(/\d+ bags/);
  const stockBefore = await badgeA.textContent();
  expect(stockBefore).toBeTruthy();

  // Sell one unit in tab A.
  await productCard.click();
  await expect(tabA.getByText('Cart (1 items)')).toBeVisible();
  await tabA.getByRole('button', { name: /Complete Sale/ }).click();
  await expect(tabA.getByText('Sale Completed').first()).toBeVisible({ timeout: 10000 });

  // Tab B shows the decremented stock without any reload.
  const badgeB = posProductCard(tabB).getByText(/\d+ bags/);
  await expect(badgeB).not.toHaveText(stockBefore!, { timeout: 10000 });
  // And specifically one less than before (parse "N bags").
  const afterCount = parseInt((await badgeB.textContent()) ?? '', 10);
  const beforeCount = parseInt(stockBefore ?? '', 10);
  expect(afterCount).toBe(beforeCount - 1);

  await context.close();
});
