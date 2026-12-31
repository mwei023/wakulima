import { useState, useRef, useEffect } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { useStore } from '@/store/useStore';
import { formatDate, formatCurrency, activeSales, centsToKes } from '@/lib/utils';
import { toast } from '@/hooks/use-toast';
import { 
  Download, Database, FileText, Shield,
  Calendar, AlertCircle, Clock, Upload, Server
} from 'lucide-react';
import * as XLSX from 'xlsx';
import jsPDF from 'jspdf';
import { createBackupPayload, saveRollingBackup, restoreFromPayload, listBackups, getBackup, MAX_BACKUPS, BackupPayload } from '@/lib/backup';
import { markManualExport } from '@/lib/backupReminder';
import { backupPayloadSchema } from '@/lib/backupSchema';
import { getLanBackupConfig, fetchLatestLanSnapshot, type LanSnapshot } from '@/lib/lanBackup';

export const BackupManager = () => {
  const { products, customers, sales, pendingOrders, loadData } = useStore();
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState(0);
  const [isRestoring, setIsRestoring] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [lanReceiverUrl] = useState(() => getLanBackupConfig().url);
  const [lanSnapshot, setLanSnapshot] = useState<LanSnapshot | null>(null);
  const [lanState, setLanState] = useState<'idle' | 'checking' | 'restoring'>('idle');
  const [lanError, setLanError] = useState<string | null>(null);
  const [localBackups, setLocalBackups] = useState<{ id: number; created_at: string }[]>([]);
  const [preview, setPreview] = useState<BackupPayload | null>(null);
  const [restoringId, setRestoringId] = useState<number | null>(null);

  const loadLocalBackups = async () => {
    try { setLocalBackups(await listBackups()); } catch { /* ignore */ }
  };
  const previewLocalBackup = async (id: number) => {
    try { setPreview(await getBackup(id)); } catch { setPreview(null); }
  };
  const restoreLocalBackup = async (id: number) => {
    if (!confirm('Restore this local backup? Current data will be replaced.')) return;
    setIsRestoring(true);
    setRestoringId(id);
    try {
      const payload = await getBackup(id);
      if (!payload) throw new Error('Backup not found');
      await restoreFromPayload(payload, { skipRoleCheck: true });
      await loadData();
      await loadLocalBackups();
      setPreview(null);
      toast({ title: 'Restore complete', description: `Restored from local backup #${id}` });
    } catch (error) {
      toast({ title: 'Restore failed', description: error instanceof Error ? error.message : 'Unknown error', variant: 'destructive' });
    } finally {
      setIsRestoring(false);
      setRestoringId(null);
    }
  };

  useEffect(() => { void loadLocalBackups(); }, []);

  const exportToExcel = async (dataType: 'all' | 'products' | 'customers' | 'sales') => {
    setIsExporting(true);
    setExportProgress(0);

    try {
      const wb = XLSX.utils.book_new();

      if (dataType === 'all' || dataType === 'products') {
        setExportProgress(25);
        const productsData = products.map(product => ({
          ID: product.id,
          Name: product.name,
          Category: product.category,
          Unit: product.unit,
          // Exports present KES, not internal integer cents.
          'Selling Price': centsToKes(product.selling_price),
          'Cost Price': centsToKes(product.cost_price),
          'Stock Quantity': product.stock_quantity,
          'Reorder Level': product.reorder_level,
          Barcode: product.barcode || '',
          'Created Date': formatDate(product.created_at),
          'Updated Date': formatDate(product.updated_at)
        }));
        const ws1 = XLSX.utils.json_to_sheet(productsData);
        XLSX.utils.book_append_sheet(wb, ws1, 'Products');
      }

      if (dataType === 'all' || dataType === 'customers') {
        setExportProgress(50);
        const customersData = customers
          .filter(c => c.id !== 'walk-in')
          .map(customer => ({
            ID: customer.id,
            Name: customer.name,
            Phone: customer.phone,
            'Credit Limit': centsToKes(customer.credit_limit),
            'Outstanding Balance': centsToKes(customer.outstanding_balance),
            'Created Date': formatDate(customer.created_at)
          }));
        const ws2 = XLSX.utils.json_to_sheet(customersData);
        XLSX.utils.book_append_sheet(wb, ws2, 'Customers');
      }

      if (dataType === 'all' || dataType === 'sales') {
        setExportProgress(75);
        const salesData = sales.map(sale => ({
          'Sale ID': sale.id,
          'Customer ID': sale.customer_id || 'Walk-in',
          'Total Amount': centsToKes(sale.total_amount),
          'Payment Method': sale.payment_method,
          Status: sale.status,
          Date: formatDate(sale.timestamp),
          'Items Count': sale.items.length
        }));
        const ws3 = XLSX.utils.json_to_sheet(salesData);
        XLSX.utils.book_append_sheet(wb, ws3, 'Sales');

        // Sales Items Detail
        const salesItemsData = sales.flatMap(sale => 
          sale.items.map(item => ({
            'Sale ID': sale.id,
            'Product ID': item.product_id,
            'Product Name': item.product_name,
            Quantity: item.quantity,
            'Unit Price': item.unit_price,
            'Line Total': item.total_line,
            'Sale Date': formatDate(sale.timestamp)
          }))
        );
        const ws4 = XLSX.utils.json_to_sheet(salesItemsData);
        XLSX.utils.book_append_sheet(wb, ws4, 'Sales Items');
      }

      setExportProgress(100);
      
      const filename = `wakulima_backup_${dataType}_${new Date().toISOString().split('T')[0]}.xlsx`;
      XLSX.writeFile(wb, filename);

      toast({
        title: "Export Successful",
        description: `Data exported to ${filename}`,
      });

    } catch (error) {
      console.error('Export error:', error);
      toast({
        title: "Export Failed",
        description: "An error occurred during export",
        variant: "destructive"
      });
    } finally {
      setIsExporting(false);
      setExportProgress(0);
    }
  };

  const generateBusinessReport = () => {
    const doc = new jsPDF();
    const pageHeight = doc.internal.pageSize.height;
    let yPos = 20;

    // Header
    doc.setFontSize(24);
    doc.text('Wakulima AgroVet - Business Report', 20, yPos);
    yPos += 15;
    
    doc.setFontSize(12);
    doc.text(`Generated: ${formatDate(new Date().toISOString())}`, 20, yPos);
    yPos += 20;

    // Business Summary
    doc.setFontSize(16);
    doc.text('Business Summary', 20, yPos);
    yPos += 10;
    
    doc.setFontSize(12);
    const totalSales = activeSales(sales).reduce((sum, sale) => sum + sale.total_amount, 0);
    const totalProfit = sales.reduce((sum, sale) => {
      return sum + sale.items.reduce((itemSum, item) => {
        const product = products.find(p => p.id === item.product_id);
        return itemSum + (product ? (item.unit_price - product.cost_price) * item.quantity : 0);
      }, 0);
    }, 0);
    const stockValue = products.reduce((sum, product) => 
      sum + (product.stock_quantity * product.cost_price), 0
    );

    const summaryData = [
      `Total Products: ${products.length}`,
      `Total Customers: ${customers.filter(c => c.id !== 'walk-in').length}`,
      `Total Sales: ${formatCurrency(totalSales)}`,
      `Total Profit: ${formatCurrency(totalProfit)}`,
      `Stock Value: ${formatCurrency(stockValue)}`,
      `Total Transactions: ${sales.length}`,
      `Profit Margin: ${totalSales > 0 ? ((totalProfit / totalSales) * 100).toFixed(1) : 0}%`
    ];

    summaryData.forEach(line => {
      if (yPos > pageHeight - 30) {
        doc.addPage();
        yPos = 20;
      }
      doc.text(line, 20, yPos);
      yPos += 8;
    });

    yPos += 10;

    // Top Products
    doc.setFontSize(16);
    doc.text('Top 10 Products by Revenue', 20, yPos);
    yPos += 10;

    const productSales = sales.reduce((acc, sale) => {
      sale.items.forEach(item => {
        if (!acc[item.product_id]) {
          acc[item.product_id] = {
            name: item.product_name,
            revenue: 0,
            quantity: 0
          };
        }
        acc[item.product_id].revenue += item.total_line;
        acc[item.product_id].quantity += item.quantity;
      });
      return acc;
    }, {} as Record<string, { name: string; revenue: number; quantity: number }>);

    const topProducts = Object.values(productSales)
      .sort((a, b) => b.revenue - a.revenue)
      .slice(0, 10);

    doc.setFontSize(12);
    topProducts.forEach((product, index) => {
      if (yPos > pageHeight - 30) {
        doc.addPage();
        yPos = 20;
      }
      doc.text(`${index + 1}. ${product.name}: ${formatCurrency(product.revenue)} (${product.quantity} units)`, 25, yPos);
      yPos += 8;
    });

    // Save
    const filename = `business_report_${new Date().toISOString().split('T')[0]}.pdf`;
    doc.save(filename);

    toast({
      title: "Report Generated",
      description: `Business report saved as ${filename}`,
    });
  };

  /** Full-data JSON export: the off-device copy that counts as a real backup. */
  const downloadJsonBackup = async () => {
    setIsExporting(true);
    setExportProgress(25);
    try {
      const payload = await createBackupPayload();
      setExportProgress(60);
      const jsonString = JSON.stringify(payload, null, 2);
      const blob = new Blob([jsonString], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `wakulima_full_backup_${new Date().toISOString().split('T')[0]}.json`;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      URL.revokeObjectURL(url);
      markManualExport();
      setExportProgress(100);
      toast({
        title: "Backup Created",
        description: "Full system backup has been downloaded",
      });
    } catch (error) {
      console.error('Backup error:', error);
      toast({
        title: "Backup Failed",
        description: "An error occurred during backup creation",
        variant: "destructive"
      });
    } finally {
      setIsExporting(false);
      setExportProgress(0);
    }
  };

  const handleRestoreFile = async (file: File) => {
    if (!window.confirm(
      'Restore will REPLACE all current data (products, customers, sales, returns, audit) ' +
      'with the contents of the backup file. Continue?'
    )) {
      return;
    }
    setIsRestoring(true);
    try {
      const text = await file.text();
      const raw: unknown = JSON.parse(text);
      const parsed = backupPayloadSchema.parse(raw) as BackupPayload;
      await restoreFromPayload(parsed);
      await loadData();
      toast({
        title: "Restore Complete",
        description: `Restored ${parsed.products.length} products, ${parsed.sales.length} sales from ${formatDate(parsed.created_at)}`,
      });
    } catch (error) {
      console.error('Restore error:', error);
      const message = error instanceof Error ? error.message : 'File is not a valid Wakulima backup';
      toast({
        title: "Restore Failed",
        description: message,
        variant: "destructive"
      });
    } finally {
      setIsRestoring(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  /** Read-only step: fetch + validate the newest snapshot before anything is replaced. */
  const checkLanBackup = async () => {
    setLanState('checking');
    setLanError(null);
    try {
      setLanSnapshot(await fetchLatestLanSnapshot());
    } catch (error) {
      setLanSnapshot(null);
      setLanError(error instanceof Error ? error.message : String(error));
    } finally {
      setLanState('idle');
    }
  };

  const restoreFromLanBackup = async () => {
    if (!lanSnapshot) return;
    const { payload, counts, createdAt } = lanSnapshot;
    // Sales that exist only on this till would be destroyed by an older
    // snapshot — the operator must see that before confirming.
    const localOnlySales = sales.filter(s => s.timestamp > createdAt).length;
    const warning = localOnlySales > 0
      ? `\n\nWARNING: ${localOnlySales} sale(s) on this till are newer than this snapshot and will be LOST.`
      : '';
    if (!window.confirm(
      `Restore will REPLACE all current data (products, customers, sales, returns, audit) ` +
      `with the snapshot from the backup computer dated ${new Date(createdAt).toLocaleString()}: ` +
      `${counts.products} products, ${counts.customers} customers, ${counts.sales} sales.` +
      `${warning}\n\nContinue?`
    )) {
      return;
    }
    setLanState('restoring');
    setLanError(null);
    try {
      // Keep a copy of what is about to be replaced in the local rolling
      // backups, so a wrong choice is recoverable without internet.
      await saveRollingBackup();
      await restoreFromPayload(payload);
      await loadData();
      setLanSnapshot(null);
      toast({
        title: 'Restored from backup computer',
        description: `Restored ${counts.products} products and ${counts.sales} sales from ${formatDate(createdAt)}. A copy of the replaced data was kept in local rolling backups.`,
      });
    } catch (error) {
      console.error('LAN restore error:', error);
      setLanError(error instanceof Error ? error.message : 'Restore failed');
      toast({
        title: 'Restore failed',
        description: error instanceof Error ? error.message : 'The snapshot could not be restored',
        variant: 'destructive',
      });
    } finally {
      setLanState('idle');
    }
  };

  const getBackupStats = () => {
    const totalSize = products.length + customers.length + sales.length + pendingOrders.length;
    const stockValue = products.reduce((sum, product) => 
      sum + (product.stock_quantity * product.cost_price), 0
    );
    const totalRevenue = activeSales(sales).reduce((sum, sale) => sum + sale.total_amount, 0);

    return {
      totalRecords: totalSize,
      stockValue,
      totalRevenue,
      lastSale: sales.length > 0 ? sales[sales.length - 1].timestamp : null
    };
  };

  const stats = getBackupStats();

  return (
    <div className="space-y-6">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-2xl font-bold">Data Export & Backup</h2>
          <p className="text-muted-foreground">Export data and manage system backups</p>
        </div>
      </div>

      {/* System Overview */}
      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-4">
        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Records</CardTitle>
            <Database className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{stats.totalRecords}</div>
            <p className="text-xs text-muted-foreground">
              Across all tables
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Stock Value</CardTitle>
            <Shield className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatCurrency(stats.stockValue)}</div>
            <p className="text-xs text-muted-foreground">
              Inventory worth
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Total Revenue</CardTitle>
            <Calendar className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-2xl font-bold">{formatCurrency(stats.totalRevenue)}</div>
            <p className="text-xs text-muted-foreground">
              All time sales
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
            <CardTitle className="text-sm font-medium">Last Activity</CardTitle>
            <Clock className="h-4 w-4 text-muted-foreground" />
          </CardHeader>
          <CardContent>
            <div className="text-lg font-bold">
              {stats.lastSale ? formatDate(stats.lastSale).split(',')[0] : 'No sales'}
            </div>
            <p className="text-xs text-muted-foreground">
              Most recent sale
            </p>
          </CardContent>
        </Card>
      </div>

      {/* Export Progress */}
      {isExporting && (
        <Alert>
          <AlertCircle className="h-4 w-4" />
          <AlertDescription>
            <div className="space-y-2">
              <p>Export in progress... {exportProgress}%</p>
              <Progress value={exportProgress} className="w-full" />
            </div>
          </AlertDescription>
        </Alert>
      )}

      {/* Quick Actions */}
      <div className="grid gap-4 md:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <Download className="h-5 w-5" />
              Data Export
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Export specific data tables in Excel format for analysis or backup
            </p>
            <div className="grid grid-cols-2 gap-2">
              <Button 
                onClick={() => exportToExcel('products')} 
                variant="outline" 
                size="sm"
                disabled={isExporting}
              >
                Products
              </Button>
              <Button 
                onClick={() => exportToExcel('customers')} 
                variant="outline" 
                size="sm"
                disabled={isExporting}
              >
                Customers
              </Button>
              <Button 
                onClick={() => exportToExcel('sales')} 
                variant="outline" 
                size="sm"
                disabled={isExporting}
              >
                Sales
              </Button>
              <Button 
                onClick={() => exportToExcel('all')} 
                variant="default" 
                size="sm"
                disabled={isExporting}
              >
                All Data
              </Button>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <FileText className="h-5 w-5" />
              Reports
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">
              Generate comprehensive business reports in PDF format
            </p>
            <div className="space-y-2">
              <Button 
                onClick={generateBusinessReport} 
                variant="outline" 
                className="w-full"
                disabled={isExporting || isRestoring}
              >
                Business Summary Report
              </Button>
              <Button 
                onClick={downloadJsonBackup} 
                variant="default" 
                className="w-full"
                disabled={isExporting || isRestoring}
              >
                <Shield className="h-4 w-4 mr-2" />
                Download Full Backup (JSON)
              </Button>
              <Button 
                onClick={() => fileInputRef.current?.click()} 
                variant="outline" 
                className="w-full"
                disabled={isExporting || isRestoring}
              >
                <Upload className="h-4 w-4 mr-2" />
                {isRestoring ? 'Restoring…' : 'Restore from Backup File'}
              </Button>
              <input
                ref={fileInputRef}
                type="file"
                accept="application/json,.json"
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void handleRestoreFile(file);
                }}
              />
            </div>
          </CardContent>
        </Card>
      </div>

      {/* Rolling local backups (Phase 11) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Database className="h-5 w-5" />
            Rolling local backups
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            On-device snapshots (last {MAX_BACKUPS} kept). Preview one to inspect its counts, or restore it to replace the current shop data.
          </p>
          {localBackups.length === 0 ? (
            <p className="text-sm text-muted-foreground">No local backups yet.</p>
          ) : (
            <div className="space-y-2">
              {localBackups.map(b => (
                <div key={b.id} className="flex flex-wrap items-center justify-between gap-2 rounded-md border p-3">
                  <span className="text-sm font-medium">Backup #{b.id} · {formatDate(b.created_at)}</span>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => void previewLocalBackup(b.id)}>Preview</Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={isRestoring}
                      onClick={() => void restoreLocalBackup(b.id)}
                    >
                      {restoringId === b.id ? 'Restoring…' : 'Restore'}
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
          {preview && (
            <div className="rounded-md border p-3 text-sm space-y-1">
              <p className="font-medium">Preview: schema v{preview.schema_version}, created {formatDate(preview.created_at)}</p>
              <p>Products: {preview.products.length} · Customers: {preview.customers.length} · Sales: {preview.sales.length}</p>
              <p>Returns: {preview.returns.length} · Payments: {preview.payments.length} · Adjustments: {preview.adjustments.length}</p>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Restore from the LAN backup receiver (ADR-001 Phase 2.1) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <Server className="h-5 w-5" />
            Restore from the Backup Computer
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Pulls the newest snapshot from the shop's backup receiver over the LAN, using the
            receiver URL and token from Settings. Useful when this till loses its data: the
            snapshot is checked and shown before anything is replaced.
          </p>
          {!lanReceiverUrl && (
            <Alert>
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>
                No backup receiver is configured. Set its URL and token under Settings → Off-device backup first.
              </AlertDescription>
            </Alert>
          )}
          {lanError && (
            <Alert variant="destructive">
              <AlertCircle className="h-4 w-4" />
              <AlertDescription>{lanError}</AlertDescription>
            </Alert>
          )}

          {lanSnapshot && (
            <div className="rounded-md border p-3 space-y-1 text-sm">
              <div className="flex items-center justify-between">
                <span className="font-medium">Snapshot on the backup computer</span>
                <Badge variant="secondary">{new Date(lanSnapshot.createdAt).toLocaleString()}</Badge>
              </div>
              <p className="text-muted-foreground">
                {lanSnapshot.counts.products} products · {lanSnapshot.counts.customers} customers ·{' '}
                {lanSnapshot.counts.sales} sales · {lanSnapshot.counts.returns} returns
              </p>
              <p className="text-muted-foreground">
                This till currently holds {products.length} products · {customers.length} customers ·{' '}
                {sales.length} sales · restoring replaces them.
              </p>
              {sales.some(s => s.timestamp > lanSnapshot.createdAt) && (
                <p className="text-destructive">
                  Some sales on this till are newer than this snapshot and will be lost.
                </p>
              )}
            </div>
          )}

          <div className="flex flex-wrap gap-2">
            <Button
              onClick={() => void checkLanBackup()}
              variant="outline"
              disabled={isRestoring || lanState !== 'idle' || lanReceiverUrl.length === 0}
            >
              {lanState === 'checking' ? 'Checking…' : 'Check backup computer'}
            </Button>
            <Button
              onClick={() => void restoreFromLanBackup()}
              variant="destructive"
              disabled={!lanSnapshot || lanState !== 'idle' || isRestoring}
            >
              {lanState === 'restoring' ? 'Restoring…' : 'Restore this snapshot'}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};