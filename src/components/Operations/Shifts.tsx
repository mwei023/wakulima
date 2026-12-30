import { useState } from 'react';
import { useStore } from '@/store/useStore';
import { useRole } from '@/hooks/useRole';
import { Clock, Lock, Unlock, DollarSign, AlertTriangle, CheckCircle2, Printer } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Label } from '@/components/ui/label';
import { formatCurrency } from '@/lib/utils';
import { toast } from '@/hooks/use-toast';
import { Shift } from '@/types';

export const Shifts = () => {
  const { shifts, openShiftAction, closeShiftAction, getActiveShiftAction } = useStore();
  const { isAdmin } = useRole();
  const [openingFloat, setOpeningFloat] = useState('');
  const [closingCash, setClosingCash] = useState('');
  const [notes, setNotes] = useState('');
  const [activeShift, setActiveShift] = useState<Shift | null>(null);
  const [loading, setLoading] = useState(false);

  const openShifts = shifts.filter(s => s.status === 'open');
  const closedShifts = shifts.filter(s => s.status === 'closed');

  const handleOpenShift = async () => {
    const floatCents = Math.round(Number(openingFloat) * 100);
    if (!Number.isSafeInteger(floatCents) || floatCents < 0) {
      toast({ title: 'Error', description: 'Opening float must be a valid amount', variant: 'destructive' });
      return;
    }
    setLoading(true);
    try {
      const shift = await openShiftAction(floatCents);
      if (shift) {
        setActiveShift(shift);
        setOpeningFloat('');
        toast({ title: 'Shift Opened', description: `Opening float: ${formatCurrency(floatCents)}` });
      }
    } finally {
      setLoading(false);
    }
  };

  const handleCloseShift = async () => {
    if (!activeShift) return;
    const cashCents = Math.round(Number(closingCash) * 100);
    if (!Number.isSafeInteger(cashCents) || cashCents < 0) {
      toast({ title: 'Error', description: 'Closing cash must be a valid amount', variant: 'destructive' });
      return;
    }
    setLoading(true);
    try {
      const shift = await closeShiftAction(activeShift.id, cashCents, notes);
      if (shift) {
        setActiveShift(null);
        setClosingCash('');
        setNotes('');
        toast({ title: 'Shift Closed', description: `Variance: ${formatCurrency(shift.variance ?? 0)}` });
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="p-6 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold">Shift Management</h1>
        <p className="text-muted-foreground">Open/close shifts and reconcile cash drawers.</p>
      </div>

      {/* Open Shift */}
      {openShifts.length === 0 ? (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Unlock className="h-4 w-4" /> Open Shift
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="max-w-sm">
              <Label>Opening Float (KES)</Label>
              <Input
                type="number"
                step="0.01"
                value={openingFloat}
                onChange={(e) => setOpeningFloat(e.target.value)}
                placeholder="0.00"
              />
            </div>
            <Button onClick={handleOpenShift} disabled={loading}>
              {loading ? 'Opening...' : 'Open Shift'}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Lock className="h-4 w-4" /> Close Shift
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <div className="text-sm text-muted-foreground">
              Active shift opened by {openShifts[0].user_name} at {new Date(openShifts[0].opened_at).toLocaleString()}
            </div>
            <div className="max-w-sm">
              <Label>Closing Cash (KES)</Label>
              <Input
                type="number"
                step="0.01"
                value={closingCash}
                onChange={(e) => setClosingCash(e.target.value)}
                placeholder="0.00"
              />
            </div>
            <div className="max-w-sm">
              <Label>Notes (optional)</Label>
              <Input
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. 200 short, 500 over"
              />
            </div>
            <Button onClick={handleCloseShift} disabled={loading} variant="destructive">
              {loading ? 'Closing...' : 'Close Shift'}
            </Button>
          </CardContent>
        </Card>
      )}

      {/* Z-Report History */}
      {closedShifts.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Printer className="h-4 w-4" /> Z-Reports
            </CardTitle>
          </CardHeader>
          <CardContent>
            <div className="space-y-4">
              {closedShifts.map(shift => (
                <div key={shift.id} className="border border-border rounded-lg p-4">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-medium">{shift.user_name}</span>
                    <Badge>{shift.status}</Badge>
                  </div>
                  <div className="text-xs text-muted-foreground mb-2">
                    {new Date(shift.opened_at).toLocaleString()} — {shift.closed_at ? new Date(shift.closed_at).toLocaleString() : '—'}
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
                    <div>
                      <span className="text-muted-foreground">Opening Float:</span>
                      <div className="font-medium">{formatCurrency(shift.opening_float)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Expected Cash:</span>
                      <div className="font-medium">{formatCurrency(shift.expected_cash)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Closing Cash:</span>
                      <div className="font-medium">{formatCurrency(shift.closing_cash ?? 0)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Variance:</span>
                      <div className={`font-medium ${shift.variance !== null && shift.variance !== 0 ? 'text-destructive' : ''}`}>
                        {formatCurrency(shift.variance ?? 0)}
                      </div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Total Sales:</span>
                      <div className="font-medium">{formatCurrency(shift.total_sales)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Cash Sales:</span>
                      <div className="font-medium">{formatCurrency(shift.total_cash_sales)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">M-Pesa Sales:</span>
                      <div className="font-medium">{formatCurrency(shift.total_mpesa_sales)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Credit Sales:</span>
                      <div className="font-medium">{formatCurrency(shift.total_credit_sales)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Refunds:</span>
                      <div className="font-medium">{formatCurrency(shift.total_refunds)}</div>
                    </div>
                    <div>
                      <span className="text-muted-foreground">Transactions:</span>
                      <div className="font-medium">{shift.transaction_count}</div>
                    </div>
                  </div>
                  {shift.notes && (
                    <div className="mt-2 text-sm text-muted-foreground">Notes: {shift.notes}</div>
                  )}
                </div>
              ))}
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
};
