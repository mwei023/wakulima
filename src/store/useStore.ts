import { create } from 'zustand';
import { persist } from 'zustand/middleware';
import { Product, Customer, Sale, CartItem, PendingOrder, PurchaseOrder, Shift, DiscountType, PaymentMethodInput, ProcessSaleOptions } from '@/types';
import { offlineManager, db, seedLocal, processLocalSale, voidLocalSale, createSyncedRecord, updateSyncedRecord, createStockAdjustment, createCreditPayment, type LocalReturn, createPurchaseOrder, receivePurchaseOrder, cancelPurchaseOrder, openShift, closeShift, getActiveShift } from '@/lib/db';
import { logSaleTransaction, createAuditLog } from '@/lib/auditLog';
import { STORE_ID } from '@/lib/backend';
import { newId } from '@/lib/ids';
import { ensureSettings } from '@/lib/settings';

interface StoreState {
  // Data
  products: Product[];
  customers: Customer[];
  sales: Sale[];
  returns: LocalReturn[];
  purchaseOrders: PurchaseOrder[];
  shifts: Shift[];
  pendingOrders: PendingOrder[];
  currentStoreId: string | null;

  // POS
  cart: CartItem[];
  selectedCustomer: Customer | null;

  // Network
  isOnline: boolean;

  // Actions
  loadData: () => Promise<void>;

  // Cart actions
  addToCart: (product: Product, quantity: number) => void;
  removeFromCart: (productId: string) => void;
  updateCartQuantity: (productId: string, quantity: number) => void;
  clearCart: () => void;
  setSelectedCustomer: (customer: Customer | null) => void;

  // Sales actions
  completeSale: (paymentMethod: PaymentMethodInput, mpesaReference?: string, options?: ProcessSaleOptions) => Promise<string | null>;
  voidSale: (saleId: string, reason: string) => Promise<string | null>;

  // Inventory actions
  updateStock: (productId: string, newQuantity: number) => Promise<void>;
  addProduct: (product: Product) => Promise<void>;
  updateProduct: (product: Product) => Promise<void>;

  // Purchase order actions
  createPurchaseOrderAction: (input: { supplier_name: string; items: { product_id: string; product_name: string; quantity: number; cost_price: number }[] }) => Promise<PurchaseOrder | null>;
  receivePurchaseOrderAction: (input: { purchase_order_id: string; received: { item_id: string; received_quantity: number }[] }) => Promise<PurchaseOrder | null>;
  cancelPurchaseOrderAction: (purchaseOrderId: string) => Promise<void>;

  // Shift actions
  openShiftAction: (openingFloat: number) => Promise<Shift | null>;
  closeShiftAction: (shiftId: string, closingCash: number, notes?: string) => Promise<Shift | null>;
  getActiveShiftAction: () => Promise<Shift | null>;

  // Customer actions
  addCustomer: (customer: Omit<Customer, 'id' | 'created_at'>) => void;
  updateCustomerBalance: (customerId: string, amount: number) => Promise<void>;

  // Orders actions
  confirmOrder: (orderId: string, saleItems: { productId: string; quantity: number }[]) => Promise<void>;
  ignoreOrder: (orderId: string) => void;

  // Category actions
  addCategory: (categoryName: string) => Promise<void>;
  removeCategory: (categoryName: string) => Promise<void>;
}

function isValidProduct(product: Product): boolean {
  return !!product
    && typeof product.id === 'string' && product.id !== ''
    && !!product.name && !!product.category && !!product.unit
    && typeof product.selling_price === 'number'
    && typeof product.cost_price === 'number'
    && typeof product.stock_quantity === 'number'
    && typeof product.reorder_level === 'number';
}

function defaultCustomer(customers: Customer[]): Customer | null {
  return customers.find(c => c.id === 'walk-in') ?? customers[0] ?? null;
}

async function refreshFromDb(set: (partial: Partial<StoreState>) => void, keepCustomer: Customer | null = null) {
  const [products, customers, sales] = await Promise.all([
    db.localProducts.toArray(),
    db.localCustomers.toArray(),
    db.localSales.orderBy('timestamp').reverse().toArray(),
  ]);
  set({
    products,
    customers,
    sales,
    currentStoreId: STORE_ID,
    selectedCustomer: keepCustomer ?? defaultCustomer(customers),
  });
  return { products, customers, sales };
}

export const useStore = create<StoreState>()(
  persist(
    (set, get) => {
      // Track browser online status for the header badge only.
      offlineManager.addStatusListener((isOnline) => {
        set({ isOnline });
      });

      return {
      // Initial state
      products: [],
      customers: [],
      sales: [],
      returns: [],
      purchaseOrders: [],
      shifts: [],
      pendingOrders: [],
      currentStoreId: null,
      cart: [],
      selectedCustomer: null,
      isOnline: offlineManager.getOnlineStatus(),

      // Data loading (IndexedDB is the database)
      loadData: async () => {
        try {
          await seedLocal();
          await ensureSettings();
          const [products, customers, sales, returns, purchaseOrders, shifts] = await Promise.all([
            db.localProducts.toArray(),
            db.localCustomers.toArray(),
            db.localSales.orderBy('timestamp').reverse().toArray(),
            db.localReturns.toArray(),
            db.localPurchaseOrders.orderBy('created_at').reverse().toArray(),
            db.localShifts.orderBy('opened_at').reverse().toArray(),
          ]);
          set({
            products,
            customers,
            sales,
            returns,
            purchaseOrders,
            shifts,
            pendingOrders: [],
            currentStoreId: STORE_ID,
            // Always default to walk-in so credit is never silently billed to
            // a registered customer. IndexedDB sorts string ids lexicographically,
            // so customers[0] is NOT reliably the walk-in customer.
            selectedCustomer: defaultCustomer(customers)
          });
        } catch (error) {
          console.error('Error loading data:', error);
        }
      },

      // Cart actions
      addToCart: (product: Product, quantity: number) => {
        if (!isValidProduct(product)) {
          console.error('Cannot add product with invalid data to cart:', product);
          return;
        }

        const { cart } = get();
        const existingItem = cart.find(item => item.product.id === product.id);

        if (existingItem) {
          set({
            cart: cart.map(item =>
              item.product.id === product.id
                ? { ...item, quantity: item.quantity + quantity, total: (item.quantity + quantity) * product.selling_price }
                : item
            )
          });
        } else {
          set({
            cart: [...cart, {
              product,
              quantity,
              total: quantity * product.selling_price
            }]
          });
        }
      },

      removeFromCart: (productId: string) => {
        if (!productId) return;
        const { cart } = get();
        set({ cart: cart.filter(item => item.product.id !== productId) });
      },

      updateCartQuantity: (productId: string, quantity: number) => {
        if (!productId) return;
        const { cart } = get();
        if (quantity <= 0) {
          get().removeFromCart(productId);
          return;
        }
        set({
          cart: cart.map(item =>
            item.product.id === productId
              ? { ...item, quantity, total: quantity * item.product.selling_price }
              : item
          )
        });
      },

      clearCart: () => {
        const { customers } = get();
        set({ cart: [], selectedCustomer: defaultCustomer(customers) });
      },

      setSelectedCustomer: (customer: Customer | null) => {
        set({ selectedCustomer: customer });
      },

      // Sales actions (atomic local transaction: stock + credit checked together)
  completeSale: async (
    paymentMethod: PaymentMethodInput,
    mpesaReference?: string,
    options?: ProcessSaleOptions
  ): Promise<string | null> => {
    const { cart, selectedCustomer, products } = get();

    const validCart = cart.filter(item => item.product?.id && typeof item.product.id === 'string' && item.product.id !== '');
    if (validCart.length !== cart.length) {
      console.warn('Removed invalid cart items');
      set({ cart: validCart });
    }

    if (validCart.length === 0) return null;

    const subtotal = validCart.reduce((sum, item) => sum + item.total, 0);
    const discountType: DiscountType = options?.discount_type ?? 'none';
    const discountValue = options?.discount_value ?? 0;
    let discount = 0;
    if (discountType === 'percentage') {
      discount = Math.round((subtotal * Math.max(0, Math.min(100, discountValue))) / 100);
    } else if (discountType === 'fixed') {
      discount = Math.min(subtotal, Math.max(0, Math.round(discountValue)));
    }
    const taxable = Math.max(0, subtotal - discount);
    const taxRate = options?.tax_rate ?? 0;
    const tax = Math.round((taxable * Math.max(0, Math.min(100, taxRate))) / 100);
    const totalAmount = taxable + tax;

    if (paymentMethod === 'credit') {
      if (!selectedCustomer || selectedCustomer.id === 'walk-in') {
        return null;
      }
      if (selectedCustomer.outstanding_balance + totalAmount > selectedCustomer.credit_limit) {
        return null;
      }
    }

    for (const item of validCart) {
      const product = products.find(p => p.id === item.product.id);
      if (!product) {
        return null;
      }
      if (item.quantity > product.stock_quantity) {
        return null;
      }
    }

    if (!validCart.every(item => isValidProduct(item.product))) {
      return null;
    }

    try {
      const saleId = await processLocalSale(
        STORE_ID,
        selectedCustomer?.id || null,
        paymentMethod,
        validCart.map(item => ({
          product_id: item.product.id,
          product_name: item.product.name,
          quantity: item.quantity,
          unit_price: item.product.selling_price,
          total_line: item.total
        })),
        subtotal,
        mpesaReference,
        null,
        { ...options, subtotal, discount_type: discountType, discount_value: discountValue, tax_rate: taxRate, payments: options?.payments }
      );

          await refreshFromDb(set as (partial: Partial<StoreState>) => void);

          set({ cart: [] });
          await logSaleTransaction(saleId, {
            total_amount: totalAmount,
            payment_method: paymentMethod,
            customer_id: selectedCustomer?.id || null,
            items: validCart.length
          });

          return saleId;
        } catch (error: unknown) {
          return null;
        }
      },

      // Void a sale: transactional reversal (restock + credit reversal) in db,
      // then refresh UI state. Returns null on success, error message otherwise.
      voidSale: async (saleId: string, reason: string) => {
        try {
          await voidLocalSale(saleId, reason);
          await refreshFromDb(set as (partial: Partial<StoreState>) => void);
          return null;
        } catch (error: unknown) {
          return error instanceof Error ? error.message : 'Void failed';
        }
      },

      // Inventory actions
      // Stock is DERIVED (ADR-002 §3.1): the UI's absolute count becomes a
      // signed adjustment EVENT (delta = wanted − current). Deltas from
      // different tills merge exactly; absolute writes would trample.
      updateStock: async (productId: string, newQuantity: number) => {
        if (newQuantity < 0) return;
        const { products } = get();
        const old = products.find(p => p.id === productId);
        if (!old || newQuantity === old.stock_quantity) return;
        await createStockAdjustment({
          product_id: productId,
          delta: newQuantity - old.stock_quantity,
          reason: 'stocktake',
          note: 'inventory edit',
        });
        // Optimistic UI; liveSync reconciles from the DB row either way.
        set({ products: products.map(p => (p.id === productId ? { ...p, stock_quantity: newQuantity } : p)) });
      },

      addProduct: async (product: Product) => {
        const newProduct: Product = {
          ...product,
          id: product.id && product.id !== '' ? product.id : newId(),
          store_id: STORE_ID,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        };

        const stamped = await createSyncedRecord('products', newProduct);
        set({ products: [...get().products, stamped] });
        await createAuditLog({ action: 'CREATE_PRODUCT', table_name: 'products', record_id: newProduct.id, new_values: newProduct });
      },

      updateProduct: async (product: Product) => {
        const { products } = get();
        const old = products.find(p => p.id === product.id);
        set({ products: products.map(p => (p.id === product.id ? product : p)) });

        // Profile fields ONLY (ADR-002 §3): stock_quantity is derived and
        // moves by adjustment events, never by a profile edit. Preserve the
        // live state stock so a profile edit never clobbers it with the DB's
        // older value.
        const { stock_quantity: _stock, device_id: _dev, device_seq: _seq, deleted_at: _del, ...profilePatch } = product;
        void _stock; void _dev; void _seq; void _del;
        const stamped = await updateSyncedRecord<Product>('products', product.id, profilePatch);
        if (stamped) set({ products: products.map(p => (p.id === product.id ? { ...stamped, stock_quantity: p.stock_quantity } : p)) });
        if (old && old.selling_price !== product.selling_price) {
          await createAuditLog({
            action: 'UPDATE_PRICE',
            table_name: 'products',
            record_id: product.id,
            old_values: { selling_price: old.selling_price },
            new_values: { selling_price: product.selling_price }
          });
        }
      },

      // Purchase order actions
      createPurchaseOrderAction: async (input) => {
        try {
          const po = await createPurchaseOrder(input);
          set({ purchaseOrders: [po, ...get().purchaseOrders] });
          return po;
        } catch (error) {
          console.error('Create purchase order failed:', error);
          return null;
        }
      },

      receivePurchaseOrderAction: async (input) => {
        try {
          const po = await receivePurchaseOrder(input);
          set({ purchaseOrders: get().purchaseOrders.map(p => (p.id === po.id ? po : p)) });
          // Refresh products since stock/cost changed
          await get().loadData();
          return po;
        } catch (error) {
          console.error('Receive purchase order failed:', error);
          return null;
        }
      },

      cancelPurchaseOrderAction: async (purchaseOrderId) => {
        try {
          await cancelPurchaseOrder(purchaseOrderId);
          set({ purchaseOrders: get().purchaseOrders.map(p => (p.id === purchaseOrderId ? { ...p, status: 'cancelled' } : p)) });
        } catch (error) {
          console.error('Cancel purchase order failed:', error);
        }
      },

      // Shift actions
      openShiftAction: async (openingFloat) => {
        try {
          const shift = await openShift({ opening_float: openingFloat });
          set({ shifts: [shift, ...get().shifts] });
          return shift;
        } catch (error) {
          console.error('Open shift failed:', error);
          return null;
        }
      },

      closeShiftAction: async (shiftId, closingCash, notes) => {
        try {
          const shift = await closeShift({ shift_id: shiftId, closing_cash: closingCash, notes });
          set({ shifts: get().shifts.map(s => (s.id === shiftId ? shift : s)) });
          return shift;
        } catch (error) {
          console.error('Close shift failed:', error);
          return null;
        }
      },

      getActiveShiftAction: async () => {
        try {
          return await getActiveShift();
        } catch (error) {
          console.error('Get active shift failed:', error);
          return null;
        }
      },

      // Customer actions
      addCustomer: (customerData) => {
        if (customerData.credit_limit < 0) throw new Error('Credit limit cannot be negative');
        const newCustomer: Customer = {
          ...customerData,
          id: newId(),
          created_at: new Date().toISOString()
        };
        set({ customers: [...get().customers, newCustomer] });
        void createSyncedRecord('customers', newCustomer).catch(e => console.error(e));
      },

      // Credit balances are derived from events (ADR-002 §3.3): the only
      // sanctioned write path here is a payment event (amount < 0). Direct debt
      // edits (amount > 0) are refused — record a credit sale instead.
      updateCustomerBalance: async (customerId: string, amount: number) => {
        if (amount > 0) {
          console.warn('updateCustomerBalance: direct debt edits are disabled (ADR-002 §3.3); record a credit sale.');
          return;
        }
        await createCreditPayment({ customer_id: customerId, amount: -amount });
        const updated = get().customers.map(customer =>
          customer.id === customerId
            ? { ...customer, outstanding_balance: customer.outstanding_balance + amount }
            : customer
        );
        set({ customers: updated });
      },

      // Orders actions (WhatsApp-style orders confirmed into credit sales)
      confirmOrder: async (orderId: string, saleItems: { productId: string; quantity: number }[]) => {
        const { pendingOrders, products } = get();
        const order = pendingOrders.find(o => o.id === orderId);

        if (order) {
          const totalAmount = saleItems.reduce((sum, item) => {
            const product = products.find(p => p.id === item.productId);
            return sum + (product ? product.selling_price * item.quantity : 0);
          }, 0);

          const saleId = await processLocalSale(
            STORE_ID,
            order.assigned_customer_id,
            'credit',
            saleItems.map(item => {
              const product = products.find(p => p.id === item.productId)!;
              return {
                product_id: product.id,
                product_name: product.name,
                quantity: item.quantity,
                unit_price: product.selling_price,
                total_line: product.selling_price * item.quantity
              };
            }),
            totalAmount
          );

          const { products: freshProducts, customers: freshCustomers } =
            await refreshFromDb(set as (partial: Partial<StoreState>) => void);

          set({
            products: freshProducts,
            customers: freshCustomers,
            sales: await db.localSales.orderBy('timestamp').reverse().toArray(),
            pendingOrders: pendingOrders.map(o =>
              o.id === orderId ? { ...o, status: 'confirmed' as const } : o
            )
          });
          await logSaleTransaction(saleId, { total_amount: totalAmount, payment_method: 'credit', from_order: orderId });
        }
      },

      ignoreOrder: (orderId: string) => {
        const { pendingOrders } = get();
        set({
          pendingOrders: pendingOrders.map(o =>
            o.id === orderId ? { ...o, status: 'ignored' as const } : o
          )
        });
      },

      // Categories derive from products; no separate table.
      addCategory: async (_categoryName: string) => {},
      removeCategory: async (_categoryName: string) => {}
      };
    },
    {
      name: 'wakulima-agrovet-store',
      partialize: (state) => ({
        pendingOrders: state.pendingOrders
      })
    }
  )
);
