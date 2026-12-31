import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from '@/components/ui/dialog';
import { useStore } from '@/store/useStore';
import { submitStocktake } from '@/lib/db';
import { toast } from '@/hooks/use-toast';

interface StocktakeProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onDone: () => void;
}

export const StocktakeDialog = ({ open, onOpenChange, onDone }: StocktakeProps) => {
  const { products } = useStore();
  const [search, setSearch] = useState('');
  const [counted, setCounted] = useState<Record<string, number>>({});
  const [note, setNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (open) {
      setCounted(Object.fromEntries(products.map(p => [p.id, p.stock_quantity])));
      setNote('');
    }
  }, [open, products]);

  const filtered = products.filter(p => p.name.toLowerCase().includes(search.toLowerCase()));

  const variance = filtered.reduce((sum, p) => sum + (counted[p.id] ?? p.stock_quantity) - p.stock_quantity, 0);

  const handleSubmit = async () => {
    setSubmitting(true);
    try {
      await submitStocktake(
        filtered.map(p => ({ product_id: p.id, counted_quantity: counted[p.id] ?? p.stock_quantity })),
        note,
      );
      toast({ title: 'Stocktake submitted', description: `${filtered.length} items counted, ${variance} units net variance` });
      onOpenChange(false);
      onDone();
    } catch (error) {
      toast({ title: 'Stocktake failed', description: error instanceof Error ? error.message : 'Unknown error', variant: 'destructive' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-3xl max-h-[85vh]">
        <DialogHeader>
          <DialogTitle>Stocktake — count and reconcile</DialogTitle>
        </DialogHeader>
        <div className="space-y-3">
          <Input placeholder="Search products..." value={search} onChange={e => setSearch(e.target.value)} />
          <div className="max-h-96 overflow-y-auto rounded-md border">
            <div className="grid grid-cols-[1fr_auto_auto_auto] gap-2 p-2 text-xs font-medium text-muted-foreground">
              <span>Product</span>
              <span className="text-right">System</span>
              <span className="text-right">Counted</span>
              <span className="text-right">Delta</span>
            </div>
            {filtered.map(p => {
              const c = counted[p.id] ?? p.stock_quantity;
              const delta = c - p.stock_quantity;
              return (
                <div key={p.id} className="grid grid-cols-[1fr_auto_auto_auto] items-center gap-2 border-t p-2">
                  <span className="truncate text-sm">{p.name}</span>
                  <span className="text-right text-sm text-muted-foreground">{p.stock_quantity}</span>
                  <Input
                    type="number"
                    className="w-24"
                    value={c}
                    onChange={e => setCounted(prev => ({ ...prev, [p.id]: Number(e.target.value) }))}
                  />
                  <span className={`text-right text-sm ${delta === 0 ? 'text-muted-foreground' : delta > 0 ? 'text-success' : 'text-destructive'}`}>
                    {delta > 0 ? `+${delta}` : delta}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="flex items-center justify-between">
            <Label htmlFor="stocktake-note" className="text-xs text-muted-foreground">Note (optional)</Label>
            <Input
              id="stocktake-note"
              value={note}
              onChange={e => setNote(e.target.value)}
              placeholder="e.g. monthly cycle count"
              className="max-w-xs"
            />
          </div>
          <p className="text-sm text-muted-foreground">
            Net variance: <span className={variance === 0 ? '' : variance > 0 ? 'text-success' : 'text-destructive'}>{variance}</span>
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={submitting}>Cancel</Button>
          <Button onClick={handleSubmit} disabled={submitting}>
            {submitting ? 'Submitting...' : `Submit ${filtered.length} counts`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};