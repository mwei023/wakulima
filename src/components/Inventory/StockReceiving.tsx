import { useState } from 'react';
import { useStore } from '@/store/useStore';
import { useRole } from '@/hooks/useRole';
import { Plus, Truck, Package, Edit3, Trash2, CheckCircle2, X, Clock, Check } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogTrigger, DialogDescription } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Label } from '@/components/ui/label';
import { formatCurrency } from '@/lib/utils';
import { toast } from '@/hooks/use-toast';
import { PurchaseOrder } from '@/types';

type POItemForm = {
  product_id: string;
  product_name: string;
  quantity: number;
  cost_price: number;
};

export const StockReceiving = () => {
  const {
    products,
    purchaseOrders,
    createPurchaseOrderAction,
    receivePurchaseOrderAction,
    cancelPurchaseOrderAction,
  } = useStore();
  const { isAdmin } = useRole();

  const [supplierName, setSupplierName] = useState('');
  const [poItems, setPoItems] = useState<POItemForm[]>([]);
  const [creating, setCreating] = useState(false);
  const [receivingPoId, setReceivingPoId] = useState<string | null>(null);
  const [receivingItems, setReceivingItems] = useState<{ item_id: string; received_quantity: number }[]>([]);
  const [receiving, setReceiving] = useState(false);

  const pendingOrders = purchaseOrders.filter(po => po.status === 'pending');
  const receivedOrders = purchaseOrders.filter(po => po.status === 'received' || po.status === 'cancelled');

  const addPoItem = () => {
    setPoItems([...poItems, { product_id: '', product_name: '', quantity: 1, cost_price: 0 }]);
  };

  const removePoItem = (index: number) => {
    setPoItems(poItems.filter((_, i) => i !== index));
  };

  const updatePoItem = (index: number, field: keyof POItemForm, value: string | number) => {
    const next = [...poItems];
    next[index] = { ...next[index], [field]: value };
    setPoItems(next);
  };

  const handleCreatePO = async () => {
    if (!supplierName.trim()) {
      toast({ title: 'Error', description: 'Supplier name is required', variant: 'destructive' });
      return;
    }
    const validItems = poItems.filter(it => it.product_id && it.quantity >= 1 && it.cost_price >= 0);
    if (validItems.length === 0) {
      toast({ title: 'Error', description: 'Add at least one valid item', variant: 'destructive' });
      return;
    }
    setCreating(true);
    try {
      const po = await createPurchaseOrderAction({
        supplier_name: supplierName.trim(),
        items: validItems,
      });
      if (po) {
        setSupplierName('');
        setPoItems([]);
        toast({ title: 'Purchase Order Created', description: `PO #${po.id.slice(0, 8)} for ${po.supplier_name}` });
      }
    } catch (error) {
      toast({ title: 'Error', description: 'Failed to create purchase order', variant: 'destructive' });
    } finally {
      setCreating(false);
    }
  };

  const startReceiving = (po: PurchaseOrder) => {
    setReceivingPoId(po.id);
    setReceivingItems(po.items.map(it => ({ item_id: it.id, received_quantity: it.received_quantity })));
  };

  const handleReceive = async () => {
    if (!receivingPoId) return;
    setReceiving(true);
    try {
      const po = await receivePurchaseOrderAction({
        purchase_order_id: receivingPoId,
        received: receivingItems,
      });
      if (po) {
        setReceivingPoId(null);
        setReceivingItems([]);
        toast({ title: 'Goods Received', description: `PO #${po.id.slice(0, 8)} is ${po.status}` });
      }
    } catch (error) {
      toast({ title: 'Error', description: 'Failed to receive goods', variant: 'destructive' });
    } finally {
      setReceiving(false);
    }
  };

  const handleCancel = async (poId: string) => {
    if (!window.confirm('Cancel this purchase order?')) return;
    try {
      await cancelPurchaseOrderAction(poId);
      toast({ title: 'Cancelled', description: 'Purchase order cancelled' });
    } catch (error) {
      toast({ title: 'Error', description: 'Failed to cancel purchase order', variant: 'destructive' });
    }
  };

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Stock Receiving</h1>
        <p className="text-muted-foreground">Receive supplier deliveries and update stock & cost prices.</p>
      </div>

      {/* Create Purchase Order */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Plus className="h-4 w-4" /> Create Purchase Order
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="col-span-2">
              <Label>Supplier Name</Label>
              <Input
                value={supplierName}
                onChange={(e) => setSupplierName(e.target.value)}
                placeholder="e.g. Agro Supply Ltd"
              />
            </div>
            <Button onClick={handleCreatePO} disabled={creating || poItems.length === 0}>
              {creating ? 'Creating...' : 'Create PO'}
            </Button>
          </div>

          <div className="border border-border p-4 rounded-lg bg-muted/50">
            <div className="flex items-center justify-between mb-2">
              <span className="font-medium">Items</span>
              <Button size="sm" onClick={addPoItem} variant="outline">
                <Plus className="h-3 w-3 mr-1" /> Add item
              </Button>
            </div>
            <div className="space-y-2">
              {poItems.map((item, index) => (
                <div key={index} className="grid grid-cols-1 md:grid-cols-12 gap-2 items-center">
                  <Select value={item.product_id} onValueChange={(v) => updatePoItem(index, 'product_id', v as string)}>
                    <SelectTrigger className="h-9">
                      <SelectValue placeholder="Product" />
                    </SelectTrigger>
                    <SelectContent>
                      {products.map(p => (
                        <SelectItem key={p.id} value={p.id}>
                          {p.name} ({p.unit}) — {formatCurrency(p.selling_price)}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <Input
                    type="number"
                    value={String(item.quantity)}
                    onChange={(e) => updatePoItem(index, 'quantity', Number(e.target.value) || 0)}
                    placeholder="Qty"
                    className="h-9"
                  />
                  <Input
                    type="number"
                    step="0.01"
                    value={String(item.cost_price / 100)}
                    onChange={(e) => updatePoItem(index, 'cost_price', Math.round((Number(e.target.value) || 0) * 100))}
                    placeholder="Cost/KES"
                    className="h-9"
                  />
                  <Button size="sm" variant="destructive" onClick={() => removePoItem(index)}>
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              ))}
              {poItems.length === 0 && (
                <p className="text-sm text-muted-foreground">No items added yet.</p>
              )}
            </div>
          </div>
        </CardContent>
      </Card>

      {/* Pending Orders */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Clock className="h-4 w-4" /> Pending Purchase Orders
          </CardTitle>
        </CardHeader>
        <CardContent>
          {pendingOrders.length === 0 ? (
            <p className="text-sm text-muted-foreground">No pending purchase orders.</p>
          ) : (
            <div className="space-y-3">
              {pendingOrders.map(po => (
                <Card key={po.id} className="border-none bg-transparent p-3">
                  <div className="flex items-center justify-between mb-2">
                    <div>
                      <span className="font-medium">PO #{po.id.slice(0, 8)}</span>
                      <span className="ml-2 text-xs badge-outline">{po.supplier_name}</span>
                    </div>
                    <Badge>{po.status}</Badge>
                  </div>
                  <div className="text-sm mb-2">
                    {po.items.length} line items &bull; {formatCurrency(po.total_amount)} &bull; {new Date(po.created_at).toLocaleDateString()}
                  </div>
                  <div className="space-y-1">
                    {po.items.map(it => (
                      <div key={it.id} className="flex justify-between text-xs text-muted-foreground">
                        <span>{it.product_name}</span>
                        <span>Ordered: {it.quantity} {it.product_name.includes('kg') ? 'kg' : 'pcs'}</span>
                        <span>Received: {it.received_quantity}</span>
                      </div>
                    ))}
                  </div>
                  <div className="mt-4 flex items-center gap-2">
                    <Dialog>
                      <DialogTrigger asChild>
                        <Button size="sm" variant="outline" onClick={() => startReceiving(po)}>
                          <Truck className="h-3 w-3 mr-1" /> Receive Goods
                        </Button>
                      </DialogTrigger>
                      <DialogContent>
                        <DialogHeader>
                          <DialogTitle>Receive Goods</DialogTitle>
                          <DialogDescription>Enter received quantities for PO #{po.id.slice(0, 8)}</DialogDescription>
                        </DialogHeader>
                        <div className="space-y-4 p-4">
                          {po.items.map(it => {
                            const alreadyReceived = it.received_quantity;
                            const remaining = it.quantity - alreadyReceived;
                            return (
                              <div key={it.id} className="flex items-center justify-between gap-2">
                                <span className="text-sm">{it.product_name}</span>
                                <span className="text-xs text-muted-foreground">Remaining: {remaining}</span>
                                <Input
                                  type="number"
                                  value={String(receivingItems.find(r => r.item_id === it.id)?.received_quantity || alreadyReceived)}
                                  onChange={(e) => {
                                    setReceivingItems(receivingItems.map(r =>
                                      r.item_id === it.id ? { ...r, received_quantity: Number(e.target.value) || alreadyReceived } : r
                                    ));
                                  }}
                                  placeholder="0"
                                  className="w-20"
                                />
                              </div>
                            );
                          })}
                        </div>
                        <div className="flex justify-end gap-2 pt-4">
                          <Button variant="outline" onClick={() => { setReceivingPoId(null); setReceivingItems([]); }}>Cancel</Button>
                          <Button onClick={handleReceive} disabled={receiving}>
                            {receiving ? 'Receiving...' : 'Receive'}
                          </Button>
                        </div>
                      </DialogContent>
                    </Dialog>
                    <Button size="sm" variant="destructive" onClick={() => handleCancel(po.id)}>
                      Cancel PO
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Received / Cancelled History */}
      {receivedOrders.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <CheckCircle2 className="h-4 w-4" /> Receiving History
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-2">
              {receivedOrders.map(po => (
                <div key={po.id} className="flex items-center justify-between text-sm p-2 border-b border-border">
                  <div>
                    <span className="font-medium">PO #{po.id.slice(0, 8)}</span>
                    <span className="ml-2 text-xs">{po.supplier_name}</span>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge>{po.status}</Badge>
                    <span className="text-muted-foreground">{formatCurrency(po.total_amount)}</span>
                  </div>
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
};
