import { useState, useEffect } from 'react';
import { useStore } from '@/store/useStore';
import { Sale } from '@/types';
import { useReactToPrint } from 'react-to-print';
import { useRef } from 'react';
import { Receipt } from '@/components/POS/Receipt';
import { Search, Printer, FileText } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { formatCurrency, formatDate } from '@/lib/utils';
import { paymentMethodLabel } from '@/lib/saleTotals';
import { getBusinessInfo, type BusinessInfo } from '@/lib/settings';
import { toast } from '@/hooks/use-toast';

export const ReceiptLookup = () => {
  const { sales, customers } = useStore();
  const [searchTerm, setSearchTerm] = useState('');
  const [foundSale, setFoundSale] = useState<Sale | null>(null);
  const [businessInfo, setBusinessInfo] = useState<BusinessInfo>({ name: '', address: '', phone: '', email: '' });
  const receiptRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void getBusinessInfo().then(setBusinessInfo);
  }, []);

  const handleSearch = () => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) {
      toast({ title: 'Error', description: 'Enter a receipt number or M-Pesa reference', variant: 'destructive' });
      return;
    }

    // Match by receipt number (numeric) or M-Pesa reference (string)
    const matches = sales.filter(s => {
      const receiptNum = s.receipt_number ? String(s.receipt_number) : '';
      const mpesaRef = (s.mpesa_reference || '').toLowerCase();
      const idSlice = s.id.slice(-6).toUpperCase().toLowerCase();
      return (
        receiptNum === term ||
        mpesaRef === term ||
        mpesaRef.includes(term) ||
        idSlice.includes(term)
      );
    });

    if (matches.length === 0) {
      setFoundSale(null);
      toast({ title: 'Not Found', description: 'No sale matches that search', variant: 'destructive' });
      return;
    }

    // Prefer exact match, then most recent
    const exact = matches.find(s => s.receipt_number === Number(term) || (s.mpesa_reference || '').toLowerCase() === term);
    setFoundSale(exact || matches.sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0]);
  };

  const customer = foundSale ? customers.find(c => c.id === foundSale.customer_id) || null : null;

  const handlePrint = useReactToPrint({
    contentRef: receiptRef,
    documentTitle: foundSale ? `Receipt-${foundSale.receipt_number || foundSale.id.slice(-6)}` : 'Receipt',
  });

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Receipt Lookup</h1>
        <p className="text-muted-foreground">Find and reprint receipts by receipt number or M-Pesa reference.</p>
      </div>

      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Search className="h-4 w-4" /> Search Sale
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex gap-2">
            <Input
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Receipt #, M-Pesa ref, or sale ID"
              onKeyDown={(e) => { if (e.key === 'Enter') handleSearch(); }}
            />
            <Button onClick={handleSearch}>
              <Search className="h-4 w-4 mr-1" /> Search
            </Button>
          </div>
        </CardContent>
      </Card>

      {foundSale && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileText className="h-4 w-4" /> Sale Details
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="grid grid-cols-2 gap-2 text-sm">
              <div>
                <span className="text-muted-foreground">Receipt #:</span>
                <div className="font-medium">{foundSale.receipt_number ? `#${String(foundSale.receipt_number).padStart(4, '0')}` : foundSale.id.slice(-6).toUpperCase()}</div>
              </div>
              <div>
                <span className="text-muted-foreground">Date:</span>
                <div className="font-medium">{formatDate(foundSale.timestamp)}</div>
              </div>
              <div>
                <span className="text-muted-foreground">Total:</span>
                <div className="font-medium">{formatCurrency(foundSale.total_amount)}</div>
              </div>
              <div>
                <span className="text-muted-foreground">Payment:</span>
                <div className="font-medium capitalize">{paymentMethodLabel(foundSale.payment_method)}</div>
              </div>
              {foundSale.mpesa_reference && (
                <div>
                  <span className="text-muted-foreground">M-Pesa Ref:</span>
                  <div className="font-medium">{foundSale.mpesa_reference}</div>
                </div>
              )}
              {customer && customer.id !== 'walk-in' && (
                <div>
                  <span className="text-muted-foreground">Customer:</span>
                  <div className="font-medium">{customer.name}</div>
                </div>
              )}
            </div>

            <div className="border border-border rounded-lg p-3">
              <div className="text-xs font-bold mb-2">Items</div>
              {foundSale.items.map((item, i) => (
                <div key={i} className="flex justify-between text-xs mb-1">
                  <span className="flex-1 truncate">{item.product_name}</span>
                  <span className="w-8 text-center">{item.quantity}</span>
                  <span className="w-16 text-right">{formatCurrency(item.total_line)}</span>
                </div>
              ))}
            </div>

            <Button onClick={handlePrint} variant="outline">
              <Printer className="h-4 w-4 mr-2" /> Reprint Receipt
            </Button>

            {/* Hidden receipt for printing */}
            <div style={{ display: 'none' }}>
              <Receipt
                ref={receiptRef}
                sale={foundSale}
                customer={customer}
                businessInfo={businessInfo}
              />
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
};
