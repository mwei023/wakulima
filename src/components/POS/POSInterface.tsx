import { useState, useRef, useEffect } from 'react';
import { Search, Trash2, CreditCard, Banknote, Smartphone, Scan, Printer, WifiOff, AlertTriangle, Loader2, CheckCircle2, XCircle } from 'lucide-react';
import { BarcodeScanner } from './BarcodeScanner';
import { Receipt } from './Receipt';
import { useReactToPrint } from 'react-to-print';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useStore } from '@/store/useStore';
import { formatCurrency } from '@/lib/utils';
import { toast } from '@/hooks/use-toast';
import { db, offlineManager } from '@/lib/db';
import { normalizeKenyanPhone, validateMpesaReference } from '@/lib/mpesa';
import { getMpesaPaymentStatus, isMpesaConfigured, requestStkPush } from '@/lib/mpesaClient';
import { Product, Sale, PaymentSplit, DiscountType } from '@/types';
import { getBusinessInfo, getTaxRate, type BusinessInfo } from '@/lib/settings';

export const POSInterface = () => {
  const {
    products,
    customers,
    cart,
    selectedCustomer,
    addToCart,
    removeFromCart,
    updateCartQuantity,
    setSelectedCustomer,
    completeSale,
  } = useStore();

  const [searchTerm, setSearchTerm] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<'cash' | 'mpesa' | 'credit'>('cash');
  const [mpesaReference, setMpesaReference] = useState('');
  const [mpesaPhone, setMpesaPhone] = useState('');
  const [mpesaStatus, setMpesaStatus] = useState<'idle' | 'sending' | 'pending' | 'success' | 'failed'>('idle');
  const [mpesaStatusText, setMpesaStatusText] = useState<string | null>(null);
  const [mpesaCheckoutId, setMpesaCheckoutId] = useState<string | null>(null);
  const mpesaServiceReady = isMpesaConfigured();
  const [showScanner, setShowScanner] = useState(false);
  const [lastSale, setLastSale] = useState<Sale | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);
  const [businessInfo, setBusinessInfo] = useState<BusinessInfo>({ name: '', address: '', phone: '', email: '' });
  const [taxRate, setTaxRate] = useState(0);
  const [discountType, setDiscountType] = useState<DiscountType>('none');
  const [discountValue, setDiscountValue] = useState(0);
  const [splitMode, setSplitMode] = useState(false);
  const [payments, setPayments] = useState<PaymentSplit[]>([]);
  const [isOnline, setIsOnline] = useState(() => offlineManager.getOnlineStatus());
  const receiptRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const listener = (online: boolean) => setIsOnline(online);
    offlineManager.addStatusListener(listener);
    return () => offlineManager.removeStatusListener(listener);
  }, []);

  useEffect(() => {
    void getBusinessInfo().then(setBusinessInfo);
    void getTaxRate().then(setTaxRate);
  }, []);

  // Leaving M-Pesa clears any in-flight STK push message.
  useEffect(() => {
    if (paymentMethod !== 'mpesa') {
      setMpesaCheckoutId(null);
      setMpesaStatus('idle');
      setMpesaStatusText(null);
      setMpesaPhone('');
    }
  }, [paymentMethod]);

  // Poll the Daraja bridge while a payment prompt is waiting for the customer.
  useEffect(() => {
    if (!mpesaCheckoutId || mpesaStatus !== 'pending') return;
    let cancelled = false;
    const startedAt = Date.now();
    const tick = async () => {
      if (Date.now() - startedAt > 120_000) {
        if (!cancelled) {
          setMpesaCheckoutId(null);
          setMpesaStatus('failed');
          setMpesaStatusText('No confirmation after 2 minutes. Check the customer\'s SMS and enter the code manually.');
        }
        return;
      }
      try {
        const result = await getMpesaPaymentStatus(mpesaCheckoutId);
        if (cancelled) return;
        if (result.status === 'success' && result.receipt) {
          setMpesaReference(result.receipt);
          setMpesaCheckoutId(null);
          setMpesaStatus('success');
          setMpesaStatusText(`Payment received — confirmation code ${result.receipt}`);
          toast({
            title: 'M-Pesa payment received',
            description: `Confirmation code ${result.receipt}. Click Complete Sale to finish.`,
          });
        } else if (result.status === 'failed') {
          setMpesaCheckoutId(null);
          setMpesaStatus('failed');
          setMpesaStatusText(result.resultDesc || 'M-Pesa payment failed. Try again or enter the code manually.');
        }
      } catch {
        // Transient network error: keep polling until the 2-minute cutoff.
      }
    };
    const interval = setInterval(() => void tick(), 3000);
    void tick();
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [mpesaCheckoutId, mpesaStatus]);

  const sendMpesaRequest = async () => {
    if (mpesaStatus === 'sending' || mpesaStatus === 'pending') return;
    const phone = normalizeKenyanPhone(mpesaPhone);
    if (!phone) {
      toast({ title: 'Invalid phone number', description: 'Enter a valid Kenyan phone number (07…, 01… or 2547…)', variant: 'destructive' });
      return;
    }
    if (cartTotal % 100 !== 0) {
      toast({ title: 'Amount not whole shillings', description: 'M-Pesa charges whole shillings only. Adjust the cart or enter the confirmation code manually.', variant: 'destructive' });
      return;
    }
    setMpesaStatus('sending');
    setMpesaStatusText(null);
    try {
      const result = await requestStkPush({
        phone,
        amountKes: cartTotal / 100,
        accountRef: 'Wakulima',
      });
      setMpesaCheckoutId(result.checkoutRequestId);
      setMpesaStatus('pending');
      setMpesaStatusText(`${result.customerMessage} — KES ${cartTotal / 100}`);
    } catch (err) {
      setMpesaStatus('failed');
      setMpesaStatusText(err instanceof Error ? err.message : 'Could not start the M-Pesa payment');
    }
  };

const filteredProducts = products.filter(product =>
    product.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
    product.category.toLowerCase().includes(searchTerm.toLowerCase()) ||
    (product.barcode && product.barcode.toLowerCase().includes(searchTerm.toLowerCase()))
  );

  const cartSubtotal = cart.reduce((sum, item) => sum + item.total, 0);
  const cartDiscount = (() => {
    if (discountType === 'percentage') return Math.round((cartSubtotal * Math.max(0, Math.min(100, discountValue))) / 100);
    if (discountType === 'fixed') return Math.min(cartSubtotal, Math.max(0, Math.round(discountValue)));
    return 0;
  })();
  const cartTaxable = Math.max(0, cartSubtotal - cartDiscount);
  const cartTax = Math.round((cartTaxable * Math.max(0, Math.min(100, taxRate))) / 100);
  const cartTotal = cartTaxable + cartTax;
  const cartItemCount = cart.reduce((sum, item) => sum + item.quantity, 0);

  const addProductToCart = (product: Product) => {
    // Lock the cart while an M-Pesa STK push is in flight or settled so the
    // amount the customer pays always matches what is on the receipt.
    if (mpesaStatus === 'pending' || mpesaStatus === 'success') {
      toast({
        title: "Cart locked",
        description: "An M-Pesa payment is pending. Complete or cancel it before editing the cart.",
        variant: "destructive"
      });
      return;
    }
    if (!product.id || product.id === null || product.id === undefined || product.id === '') {
      toast({
        title: "Invalid Product",
        description: `Product ${product.name} has an invalid ID. Please refresh the page.`,
        variant: "destructive"
      });
      return;
    }

    if (product.stock_quantity <= 0) {
      toast({
        title: "Out of Stock",
        description: `${product.name} is out of stock`,
        variant: "destructive"
      });
      return;
    }

    // Never let the cart hold more than is physically on the shelf.
    const cartQty = cart.find(item => item.product.id === product.id)?.quantity ?? 0;
    if (cartQty + 1 > product.stock_quantity) {
      toast({
        title: "Insufficient Stock",
        description: `Only ${product.stock_quantity - cartQty} more units available`,
        variant: "destructive"
      });
      return;
    }
    addToCart(product, 1);
    setSearchTerm('');
  };

  const updateQuantity = (productId: string, newQuantity: number) => {
    // Lock the cart while an M-Pesa STK push is in flight or settled.
    if (mpesaStatus === 'pending' || mpesaStatus === 'success') {
      toast({
        title: "Cart locked",
        description: "An M-Pesa payment is pending. Complete or cancel it before editing the cart.",
        variant: "destructive"
      });
      return;
    }
    if (!productId || productId === null || productId === undefined || productId === '') {
      toast({
        title: "Invalid Product",
        description: "Cannot update quantity for product with invalid ID",
        variant: "destructive"
      });
      return;
    }

    if (newQuantity <= 0) {
      removeFromCart(productId);
      return;
    }

    const product = products.find(p => p.id === productId);
    if (product && newQuantity > product.stock_quantity) {
      toast({
        title: "Insufficient Stock",
        description: `Only ${product.stock_quantity} units available`,
        variant: "destructive"
      });
      return;
    }
    updateCartQuantity(productId, newQuantity);
  };

  const updatePayment = (index: number, patch: Partial<PaymentSplit>) => {
    setPayments(prev => prev.map((p, i) => (i === index ? { ...p, ...patch } : p)));
  };

  const calculateProfit = () => {
    return cart.reduce((sum, item) => {
      const product = products.find(p => p.id === item.product.id);
      if (product) {
        return sum + ((item.product.selling_price - product.cost_price) * item.quantity);
      }
      return sum;
    }, 0);
  };

  const processSale = async () => {
    if (isProcessing) return;

    if (cart.length === 0) {
      toast({
        title: "Error",
        description: "Cart is empty",
        variant: "destructive"
      });
      return;
    }

    setIsProcessing(true);

    // M-Pesa confirmation code is mandatory — it ties the sale to the
    // Safaricom statement and can only be used once.
    if (paymentMethod === 'mpesa') {
      try {
        validateMpesaReference(mpesaReference);
      } catch (err) {
        toast({
          title: "M-Pesa confirmation code required",
          description: err instanceof Error ? err.message : 'Enter the 10-character code from the M-Pesa SMS.',
          variant: "destructive"
        });
        setIsProcessing(false);
        return;
      }
    }

    const totalSnapshot = cartTotal;
    const customerSnapshot = selectedCustomer;

    const salePayments: PaymentSplit[] | undefined = splitMode && payments.length > 0
      ? payments.map(p => ({ ...p, amount: Math.round(p.amount) }))
      : undefined;
    if (salePayments) {
      const paid = salePayments.reduce((sum, p) => sum + p.amount, 0);
      if (paid !== Math.round(cartTotal) || salePayments.some(p => p.amount <= 0)) {
        toast({
          title: "Split payment total mismatch",
          description: `Payments total ${formatCurrency(paid)} but the sale total is ${formatCurrency(Math.round(cartTotal))}. Adjust the split amounts.`,
          variant: "destructive"
        });
        setIsProcessing(false);
        return;
      }
    }

    // Check credit limit if paying with credit
    if (paymentMethod === 'credit' && customerSnapshot) {
      if (customerSnapshot.id === 'walk-in') {
        toast({
          title: "Error", 
          description: "Credit sales require a registered customer",
          variant: "destructive"
        });
        setIsProcessing(false);
        return;
      }
      
      const newBalance = customerSnapshot.outstanding_balance + totalSnapshot;
      if (newBalance > customerSnapshot.credit_limit) {
        toast({
          title: "Credit Limit Exceeded",
          description: `Customer limit: ${formatCurrency(customerSnapshot.credit_limit)}`,
          variant: "destructive"
        });
        setIsProcessing(false);
        return;
      }
    }

    const saleId = await completeSale(
        splitMode && salePayments ? 'cash' : paymentMethod,
        paymentMethod === 'mpesa' ? mpesaReference.trim() : undefined,
        {
          discount_type: discountType,
          discount_value: discountValue,
          tax_rate: taxRate,
          payments: salePayments,
        }
      );
    if (!saleId) {
      toast({
        title: "Sale Failed",
        description: "Could not complete the sale. Check stock levels and try again.",
        variant: "destructive"
      });
      setIsProcessing(false);
    } else {
      // completeSale returns the canonical saleId on success — use it directly
      // instead of guessing the newest sale (which could belong to another till).
      const saved = await db.localSales.get(saleId);
      if (saved) setLastSale(saved);
      toast({
        title: "Sale Completed",
        description: `Sale of ${formatCurrency(totalSnapshot)} completed successfully`,
      });
      setPaymentMethod('cash');
      setMpesaReference('');
      setMpesaPhone('');
      setMpesaCheckoutId(null);
      setMpesaStatus('idle');
      setMpesaStatusText(null);
      setIsProcessing(false);
    }
  };

  const handlePrint = useReactToPrint({
    contentRef: receiptRef,
    pageStyle: `
      @page { 
        size: 80mm auto; 
        margin: 0; 
      } 
      @media print { 
        body { 
          -webkit-print-color-adjust: exact; 
        } 
      }
    `
  });

  const handleBarcodeScanned = (barcode: string) => {
    const product = products.find(p => 
      p.barcode === barcode || 
      p.id === barcode ||
      p.name.toLowerCase().includes(barcode.toLowerCase())
    );
    
    if (product) {
      addProductToCart(product);
      setShowScanner(false);
    } else {
      toast({
        title: "Product Not Found",
        description: `No product found for barcode: ${barcode}`,
        variant: "destructive"
      });
    }
  };

  if (showScanner) {
    return (
      <div className="p-6">
        <BarcodeScanner 
          onScan={handleBarcodeScanned}
          onClose={() => setShowScanner(false)}
        />
      </div>
    );
  }

  return (
    <div className="space-y-6 p-6">
      {/* Offline Status Indicators */}
      {!isOnline && (
        <Alert className="border-orange-200 bg-orange-50">
          <AlertTriangle className="h-4 w-4" />
          <AlertDescription className="flex items-center justify-between">
            <span>You are offline. Sales are saved on this device and all features keep working.</span>
            <Badge variant="outline" className="ml-2">
              <WifiOff className="h-3 w-3 mr-1" />
              Offline
            </Badge>
          </AlertDescription>
        </Alert>
      )}

      {/* Hidden Receipt for Printing */}
      {lastSale && (
        <div className="hidden">
          <Receipt
            ref={receiptRef}
            sale={lastSale}
            customer={selectedCustomer}
            businessInfo={businessInfo}
          />
        </div>
      )}
      
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Product Search & Selection */}
        <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <Search className="h-5 w-5" />
              Product Search
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setShowScanner(true)}
            >
              <Scan className="h-4 w-4 mr-2" />
              Scan
            </Button>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <Input
            placeholder="Search products..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className="text-lg"
          />
          
          <div className="grid grid-cols-1 gap-2 max-h-96 overflow-y-auto">
            {filteredProducts.map((product) => (
              <Card key={`product-${product.id}`} className="cursor-pointer hover:bg-muted/50" onClick={() => addProductToCart(product)}>
                <CardContent className="p-3">
                  <div className="flex justify-between items-start">
                    <div>
                      <h4 className="font-medium">{product.name}</h4>
                      <p className="text-sm text-muted-foreground">{product.category}</p>
                      <p className="font-bold text-primary">{formatCurrency(product.selling_price)}</p>
                    </div>
                    <div className="text-right">
                      <Badge variant={product.stock_quantity <= product.reorder_level ? "destructive" : "secondary"}>
                        {product.stock_quantity} {product.unit}s
                      </Badge>
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </CardContent>
      </Card>

        {/* Cart & Checkout */}
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center justify-between">
              <span>Cart ({cartItemCount} items)</span>
              {lastSale && (
                <Button variant="outline" size="sm" onClick={handlePrint}>
                  <Printer className="h-4 w-4 mr-2" />
                  Print Receipt
                </Button>
              )}
            </CardTitle>
          </CardHeader>
        <CardContent className="space-y-4">
          {/* Customer Selection */}
          <div>
            <label className="text-sm font-medium">Customer</label>
            <Select value={selectedCustomer?.id || ''} onValueChange={(value) => {
              const customer = customers.find(c => c.id === value);
              setSelectedCustomer(customer || null);
            }}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {customers.map((customer) => (
                  <SelectItem key={customer.id} value={customer.id}>
                    <div>
                      <div className="font-medium">{customer.name}</div>
                      {customer.id !== 'walk-in' && (
                        <div className="text-xs text-muted-foreground">
                          Balance: {formatCurrency(customer.outstanding_balance)} / 
                          Limit: {formatCurrency(customer.credit_limit)}
                        </div>
                      )}
                    </div>
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Cart Items */}
          <div className="space-y-2 max-h-64 overflow-y-auto">
            {cart.length === 0 ? (
              <p className="text-center text-muted-foreground py-8">Cart is empty</p>
            ) : (
              cart.map((item, index) => (
                <div key={`cart-item-${item.product.id}-${index}`} className="flex items-center justify-between p-2 border rounded">
                  <div className="flex-1">
                    <p className="font-medium text-sm">{item.product.name}</p>
                    <p className="text-xs text-muted-foreground">{formatCurrency(item.product.selling_price)} each</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => updateQuantity(item.product.id, item.quantity - 1)}
                    >
                      -
                    </Button>
                    <span className="w-8 text-center">{item.quantity}</span>
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => updateQuantity(item.product.id, item.quantity + 1)}
                    >
                      +
                    </Button>
                    <Button
                      size="sm"
                      variant="destructive"
                      onClick={() => removeFromCart(item.product.id)}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                  <div className="w-20 text-right font-medium">
                    {formatCurrency(item.total)}
                  </div>
                </div>
              ))
            )}
          </div>

          {cart.length > 0 && (
            <>
              {/* Payment Method */}
              <div>
                <label className="text-sm font-medium">Payment Method</label>
                <div className="flex gap-2 mt-2">
                  <Button
                    variant={paymentMethod === 'cash' ? 'default' : 'outline'}
                    onClick={() => setPaymentMethod('cash')}
                    className="flex-1"
                  >
                    <Banknote className="h-4 w-4 mr-1" />
                    Cash
                  </Button>
                  <Button
                    variant={paymentMethod === 'mpesa' ? 'default' : 'outline'}
                    onClick={() => setPaymentMethod('mpesa')}
                    className="flex-1"
                  >
                    <Smartphone className="h-4 w-4 mr-1" />
                    M-Pesa
                  </Button>
                  <Button
                    variant={paymentMethod === 'credit' ? 'default' : 'outline'}
                    onClick={() => setPaymentMethod('credit')}
                    className="flex-1"
                  >
                    <CreditCard className="h-4 w-4 mr-1" />
                    Credit
                  </Button>
                </div>
                <label className="flex items-center gap-2 mt-2 text-sm">
                  <input
                    type="checkbox"
                    checked={splitMode}
                    onChange={e => {
                      setSplitMode(e.target.checked);
                      if (e.target.checked) setPayments([{ method: 'cash', amount: Math.round(cartTotal) }]);
                      else setPayments([]);
                    }}
                  />
                  Split payment (multiple methods)
                </label>
                {splitMode && (
                  <div className="space-y-2 mt-2">
                    {payments.map((p, index) => (
                      <div key={index} className="flex gap-2 items-center">
                        <Select
                          value={p.method}
                          onValueChange={(value) => updatePayment(index, { method: value as PaymentSplit['method'] })}
                        >
                          <SelectTrigger className="w-32">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="cash">Cash</SelectItem>
                            <SelectItem value="mpesa">M-Pesa</SelectItem>
                            <SelectItem value="credit">Credit</SelectItem>
                          </SelectContent>
                        </Select>
                        <Input
                          type="number"
                          min={0}
                          value={p.amount / 100}
                          onChange={e => updatePayment(index, { amount: Math.round(Number(e.target.value) * 100) })}
                          placeholder="Amount (KES)"
                          className="flex-1"
                        />
                        {p.method === 'mpesa' && (
                          <Input
                            value={p.reference ?? ''}
                            onChange={e => updatePayment(index, { reference: e.target.value })}
                            placeholder="M-Pesa code"
                            maxLength={32}
                            className="flex-1"
                          />
                        )}
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          onClick={() => setPayments(prev => prev.filter((_, i) => i !== index))}
                        >
                          <XCircle className="h-4 w-4" />
                        </Button>
                      </div>
                    ))}
                    <div className="flex gap-2 items-center">
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        onClick={() => setPayments(prev => [...prev, { method: 'cash', amount: 0 }])}
                      >
                        Add method
                      </Button>
                      <span className="text-sm text-muted-foreground">
                        Paid {formatCurrency(payments.reduce((s, p) => s + Math.round(p.amount), 0))} / {formatCurrency(Math.round(cartTotal))}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              {/* M-Pesa: optional Daraja STK push + mandatory confirmation code */}
              {!splitMode && paymentMethod === 'mpesa' && (
                <div className="space-y-3">
                  {mpesaServiceReady && (
                    <div className="rounded-md border p-3 space-y-2">
                      <p className="text-sm font-medium">Send M-Pesa request to customer</p>
                      <p className="text-xs text-muted-foreground">
                        Safaricom sends a PIN prompt to this phone. When the customer pays, the confirmation code fills in below.
                      </p>
                      <div className="flex gap-2">
                        <Input
                          value={mpesaPhone}
                          onChange={(e) => setMpesaPhone(e.target.value)}
                          placeholder="Customer phone, e.g. 0712345678"
                          inputMode="tel"
                          maxLength={16}
                          disabled={mpesaStatus === 'sending' || mpesaStatus === 'pending'}
                        />
                        <Button
                          type="button"
                          variant="outline"
                          onClick={sendMpesaRequest}
                          disabled={mpesaStatus === 'sending' || mpesaStatus === 'pending' || mpesaPhone.trim().length === 0}
                        >
                          {mpesaStatus === 'sending' ? 'Sending…' : 'Send request'}
                        </Button>
                      </div>
                      {mpesaStatus === 'pending' && (
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="flex items-center gap-1 text-amber-700">
                            <Loader2 className="h-3 w-3 animate-spin" />
                            {mpesaStatusText || 'Waiting for customer to enter PIN…'}
                          </span>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            onClick={() => {
                              setMpesaCheckoutId(null);
                              setMpesaStatus('idle');
                              setMpesaStatusText('Stopped waiting. Enter the SMS code manually when paid.');
                            }}
                          >
                            Stop waiting
                          </Button>
                        </div>
                      )}
                      {mpesaStatus === 'success' && (
                        <p className="text-xs text-success flex items-center gap-1">
                          <CheckCircle2 className="h-3 w-3" />
                          {mpesaStatusText}
                        </p>
                      )}
                      {mpesaStatus === 'failed' && mpesaStatusText && (
                        <p className="text-xs text-destructive flex items-center gap-1">
                          <XCircle className="h-3 w-3" />
                          {mpesaStatusText}
                        </p>
                      )}
                    </div>
                  )}
                  <div>
                    <label className="text-sm font-medium">M-Pesa confirmation code</label>
                    <Input
                      value={mpesaReference}
                      onChange={(e) => setMpesaReference(e.target.value)}
                      placeholder="10-character code from SMS, e.g. QGH7X2M9NP"
                      maxLength={32}
                      className="mt-2"
                    />
                    <p className="text-xs text-muted-foreground mt-1">
                      Must be the code from the M-Pesa SMS — not a phone number. Each code can be used once.
                    </p>
                  </div>
                </div>
              )}

              {/* Totals */}
              <div className="border-t pt-4 space-y-1">
                <div className="flex justify-between text-sm text-muted-foreground">
                  <span>Subtotal:</span>
                  <span>{formatCurrency(cartSubtotal)}</span>
                </div>
                {cartDiscount > 0 && (
                  <div className="flex justify-between text-sm text-success">
                    <span>Discount:</span>
                    <span>-{formatCurrency(cartDiscount)}</span>
                  </div>
                )}
                <div className="flex justify-between text-sm text-muted-foreground">
                  <span>Tax ({taxRate}%):</span>
                  <span>{formatCurrency(cartTax)}</span>
                </div>
                <div className="flex justify-between text-lg font-bold">
                  <span>Total:</span>
                  <span>{formatCurrency(cartTotal)}</span>
                </div>
                <div className="flex justify-between text-sm text-muted-foreground">
                  <span>Est. Profit:</span>
                  <span className="text-success">{formatCurrency(calculateProfit())}</span>
                </div>
              </div>

              {/* Discount */}
              <div className="rounded-md border p-3 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-medium">Discount</span>
                  <Button
                    type="button"
                    size="sm"
                    variant={discountType !== 'none' ? 'default' : 'outline'}
                    onClick={() => setDiscountType(discountType === 'none' ? 'percentage' : 'none')}
                  >
                    {discountType === 'none' ? 'Add discount' : 'Remove discount'}
                  </Button>
                </div>
                {discountType !== 'none' && (
                  <div className="flex gap-2">
                    <Select value={discountType} onValueChange={(value) => setDiscountType(value as DiscountType)}>
                      <SelectTrigger className="w-40">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="percentage">Percentage</SelectItem>
                        <SelectItem value="fixed">Fixed amount</SelectItem>
                      </SelectContent>
                    </Select>
                    <Input
                      type="number"
                      min={0}
                      step={discountType === 'percentage' ? '0.01' : '1'}
                      value={discountValue}
                      onChange={e => setDiscountValue(Number(e.target.value))}
                      placeholder={discountType === 'percentage' ? '10' : '0'}
                      className="flex-1"
                    />
                  </div>
                )}
              </div>

              {/* Checkout Button */}
              <Button
                onClick={processSale}
                disabled={isProcessing || (paymentMethod === 'mpesa' && (mpesaStatus === 'sending' || mpesaStatus === 'pending'))}
                className="w-full"
                size="lg"
              >
                {isProcessing
                  ? 'Processing...'
                  : paymentMethod === 'mpesa' && mpesaStatus === 'pending'
                    ? 'Waiting for M-Pesa…'
                    : `Complete Sale - ${formatCurrency(cartTotal)}`}
              </Button>
            </>
          )}
        </CardContent>
        </Card>
      </div>
    </div>
  );
};