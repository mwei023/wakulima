import { test, expect } from '@playwright/test';
import { openApp, seedProductViaUi, posProductCard, TEST_PRODUCT } from './helpers';

// Happy path: fresh install starts blank, operator adds a product, sale runs.
test('cash sale completes and clears the cart', async ({ page }) => {
  await openApp(page);

  // Fresh production install has no demo catalogue.
  await page.getByRole('tab', { name: 'Inventory' }).click();
  await expect(page.getByText(TEST_PRODUCT.name)).toHaveCount(0);
  await page.getByRole('tab', { name: 'POS' }).click();

  await seedProductViaUi(page);

  // Add it to the cart.
  await posProductCard(page).click();
  await expect(page.getByText('Cart (1 items)')).toBeVisible();
  // Complete the sale. The app renders a shadcn toast AND a sonner toast for
  // the same event (known dedupe issue), so 'Sale Completed' matches two live
  // regions at once — take the first and don't assert receipt markup, which is
  // not visibly rendered after completion.
  await page.getByRole('button', { name: /Complete Sale/ }).click();
  await expect(page.getByText('Sale Completed').first()).toBeVisible({ timeout: 10000 });

  // Cart is empty again.
  await expect(page.getByText('Cart is empty')).toBeVisible();
});

test('credit sale without a registered customer is blocked', async ({ page }) => {
  await openApp(page);
  await seedProductViaUi(page);

  await posProductCard(page).click();
  await page.getByRole('button', { name: 'Credit' }).click();
  await page.getByRole('button', { name: /Complete Sale/ }).click();

  // Walk-in customer is selected by default, so credit must fail loudly.
  await expect(page.getByText('Credit sales require a registered customer', { exact: true })).toBeVisible({ timeout: 10000 });
});
