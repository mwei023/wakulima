import { expect, type BrowserContext, type Page } from '@playwright/test';

/**
 * Test-only browser setup:
 *  - suppress the delayed Install prompt (it sits over bottom buttons), and
 *  - let clicks pass through notification toasts (the app renders both a
 *    shadcn and a sonner toast, which can linger over the Complete Sale /
 *    backup buttons while the test is still running).
 * Neither changes app behaviour; they just keep the E2E driver deterministic.
 */
export async function installTestHooks(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(() => {
    try {
      localStorage.setItem('installPromptDismissed', 'true');
    } catch {
      /* localStorage unavailable in opaque origins */
    }
    const inject = () => {
      const style = document.createElement('style');
      style.textContent = `
        [role="region"][aria-label^="Notifications"],
        [role="region"][aria-label^="Notifications"] *,
        [data-sonner-toaster],
        [data-sonner-toaster] * { pointer-events: none !important; }
      `;
      document.head.appendChild(style);
    };
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', inject);
    } else {
      inject();
    }
  });
}

export const TEST_ADMIN = {
  name: 'Store Admin',
  email: 'admin@wakulima.local',
  pin: '1234',
};

/**
 * Open the app as a fresh till with test hooks installed. On a blank install
 * the app now requires first-run admin setup, so complete it through the real
 * UI (the same path a shop owner takes).
 */
export async function openApp(page: Page): Promise<void> {
  await installTestHooks(page);
  await page.goto('/');

  const setupHeading = page.getByRole('heading', { name: 'Set up your till' });
  const posTab = page.getByRole('tab', { name: 'POS' });
  await expect(setupHeading.or(posTab)).toBeVisible({ timeout: 15000 });

  if (await setupHeading.isVisible()) {
    await page.getByLabel('Full Name').fill(TEST_ADMIN.name);
    await page.getByLabel('Email').fill(TEST_ADMIN.email);
    await page.getByLabel('PIN (4-8 digits)').fill(TEST_ADMIN.pin);
    await page.getByLabel('Confirm PIN').fill(TEST_ADMIN.pin);
    await page.getByRole('button', { name: 'Create Admin Account' }).click();
  }

  await expect(posTab).toBeVisible({ timeout: 15000 });
}

/** Sign out of the current till session, then unlock as a specific profile. */
export async function signOutAndUnlockAs(page: Page, name: string, pin: string): Promise<void> {
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.getByRole('heading', { name: 'Unlock till' })).toBeVisible({ timeout: 10000 });
  await page.getByRole('button', { name: new RegExp(name) }).click();
  await page.getByLabel('PIN', { exact: true }).fill(pin);
  await page.getByRole('button', { name: 'Unlock' }).click();
  await expect(page.getByRole('tab', { name: 'POS' })).toBeVisible({ timeout: 10000 });
}

/**
 * E2E shop data is created through the real UI (production starts blank).
 * The product matches the old seeded fixture the money-path specs assume:
 * KES 35 selling, 25 bags in stock, unit "bag".
 */
export const TEST_PRODUCT = {
  name: 'Dairy Meal 70kg',
  category: 'Animal Feed',
  unit: 'bag',
  costPrice: '32',
  sellingPrice: '35',
  stock: '25',
  reorderLevel: '10',
};

export async function seedProductViaUi(page: Page, overrides: Partial<typeof TEST_PRODUCT> = {}) {
  const product = { ...TEST_PRODUCT, ...overrides };

  await page.getByRole('tab', { name: 'Inventory' }).click();
  await page.getByRole('button', { name: 'Add Product' }).first().click();

  const dialog = page.getByRole('dialog').filter({ hasText: 'Add New Product' });
  await expect(dialog).toBeVisible({ timeout: 15000 });

  await dialog.getByLabel('Product Name').fill(product.name);

  // Category is a Radix combobox; with a blank install there are no existing
  // categories, so create the first one through its dialog.
  await dialog.getByRole('combobox').click();
  await page.getByRole('option', { name: /Add new category/ }).click();
  const categoryDialog = page.getByRole('dialog').filter({ hasText: 'Add New Category' });
  await expect(categoryDialog).toBeVisible();
  await categoryDialog.getByLabel('Category Name').fill(product.category);
  await categoryDialog.getByRole('button', { name: 'Add Category' }).click();

  await dialog.getByLabel('Unit').fill(product.unit);
  await dialog.getByLabel('Cost Price (KES)').fill(product.costPrice);
  await dialog.getByLabel('Selling Price (KES)').fill(product.sellingPrice);
  await dialog.getByLabel('Stock Quantity').fill(product.stock);
  await dialog.getByLabel('Reorder Level').fill(product.reorderLevel);
  await dialog.getByRole('button', { name: 'Add Product' }).click();

  await expect(dialog).toBeHidden({ timeout: 15000 });

  // Back on POS, the product is sellable.
  await page.getByRole('tab', { name: 'POS' }).click();
  await expect(posProductCard(page, product.name)).toBeVisible({ timeout: 15000 });
}

/**
 * The clickable POS product card. Targeted by container (not getByText) so a
 * lingering "Product Added" toast with the same name can never be clicked.
 */
export function posProductCard(page: Page, name = TEST_PRODUCT.name) {
  return page
    .getByRole('tabpanel')
    .locator('div.cursor-pointer', { hasText: name })
    .first();
}
