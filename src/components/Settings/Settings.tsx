import { useEffect, useState } from 'react';
import { useStore } from '@/store/useStore';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Separator } from '@/components/ui/separator';
import { 
  Settings as SettingsIcon, 
  Download, 
  WifiOff,
  CheckCircle,
  HardDrive,
  ShieldAlert,
  ShieldCheck
} from 'lucide-react';
import { CategoryManager } from './CategoryManager';
import { UserManager } from './UserManager';
import { toast } from '@/hooks/use-toast';
import { formatCurrency, activeSales, centsToKes } from '@/lib/utils';
import { getStorageStatus, formatBytes, StorageStatus as StorageStatusInfo } from '@/lib/storage';
import { daysSinceLastOffDeviceBackup } from '@/lib/backupReminder';
import {
  getLanBackupConfig,
  setLanBackupConfig,
  getLastLanPush,
  pushToLanReceiver,
} from '@/lib/lanBackup';
import {
  getSyncConfig,
  configureSync,
  clearSyncConfig,
  getSyncStatus,
  subscribeSyncStatus,
  runSyncNow,
  getDeadLettered,
  retryDeadLetter,
  retryAllDeadLetters,
  clearDeadLettered,
} from '@/lib/sync-client';
import {
  getMpesaConfig,
  configureMpesa,
  clearMpesaConfig,
  isMpesaConfigured,
} from '@/lib/mpesaClient';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import type { BadgeProps } from '@/components/ui/badge';
import { getTaxRate, setTaxRate, getBusinessInfo, setBusinessInfo, type BusinessInfo } from '@/lib/settings';

export const Settings = () => {
  const { isOnline, sales } = useStore();
  const [storage, setStorage] = useState<StorageStatusInfo | null>(null);
  const [lanUrl, setLanUrl] = useState('');
  const [lanToken, setLanToken] = useState('');
  const [lanStatus, setLanStatus] = useState<'idle' | 'pushing' | 'ok' | 'failed'>('idle');
  const [lanMessage, setLanMessage] = useState<string | null>(null);
  const [lanLast, setLanLast] = useState<string | null>(null);
  const [syncUrl, setSyncUrl] = useState('');
  const [syncToken, setSyncToken] = useState('');
  const [syncStatus, setSyncStatus] = useState(getSyncStatus());
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [mpesaUrl, setMpesaUrl] = useState('');
  const [mpesaToken, setMpesaToken] = useState('');
  const [mpesaConfigured, setMpesaConfigured] = useState(false);
  const [mpesaMsg, setMpesaMsg] = useState<string | null>(null);
  const [taxRate, setTaxRateInput] = useState('0');
  const [businessInfo, setBusinessInfoState] = useState<BusinessInfo>({ name: '', address: '', phone: '', email: '' });
  const [settingsMsg, setSettingsMsg] = useState<string | null>(null);
  const [deadLetters, setDeadLetters] = useState<ReturnType<typeof getDeadLettered>>([]);
  const [deadMsg, setDeadMsg] = useState<string | null>(null);

  const reloadDeadLetters = () => setDeadLetters(getDeadLettered());

  useEffect(() => {
    void getTaxRate().then(rate => setTaxRateInput(String(rate)));
    void getBusinessInfo().then(info => setBusinessInfoState(info));
    reloadDeadLetters();
  }, []);

  const retryOne = async (seq: number) => {
    setDeadMsg(null);
    const ok = await retryDeadLetter(seq);
    if (ok) {
      setDeadMsg('Requeued — sync will retry it on the next cycle');
      await runSyncNow().catch(() => undefined);
    } else {
      setDeadMsg('That entry has no stored payload to retry');
    }
    reloadDeadLetters();
  };

  const retryAll = async () => {
    setDeadMsg(null);
    const n = await retryAllDeadLetters();
    setDeadMsg(`Requeued ${n} entr${n === 1 ? 'y' : 'ies'} — sync will retry them`);
    await runSyncNow().catch(() => undefined);
    reloadDeadLetters();
  };

  const clearAllDead = () => {
    clearDeadLettered();
    setDeadMsg('Dead-letter queue cleared');
    reloadDeadLetters();
  };

  const saveTaxRate = () => {
    const rate = Number(taxRate);
    if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
      setSettingsMsg('Tax rate must be between 0 and 100');
      return;
    }
    void setTaxRate(rate)
      .then(() => { setSettingsMsg('Tax rate saved'); toast({ title: 'Tax rate saved', description: `${rate}% applies to new sales` }); })
      .catch(err => setSettingsMsg(err instanceof Error ? err.message : 'Could not save tax rate'));
  };

  const saveBusinessInfo = () => {
    if (!businessInfo.name.trim()) {
      setSettingsMsg('Business name is required');
      return;
    }
    void setBusinessInfo({ ...businessInfo, name: businessInfo.name.trim() })
      .then(() => { setSettingsMsg('Business info saved'); toast({ title: 'Business info saved', description: 'Receipts and reports will use this profile' }); })
      .catch(err => setSettingsMsg(err instanceof Error ? err.message : 'Could not save business info'));
  };

  useEffect(() => {
    const cfg = getSyncConfig();
    if (cfg) {
      setSyncUrl(cfg.url);
      setSyncToken(cfg.token);
    }
    return subscribeSyncStatus(() => setSyncStatus(getSyncStatus()));
  }, []);

  useEffect(() => {
    void getStorageStatus().then(setStorage);
    const cfg = getLanBackupConfig();
    setLanUrl(cfg.url);
    setLanToken(cfg.token);
    setLanLast(getLastLanPush()?.at ?? null);
    const mpesa = getMpesaConfig();
    setMpesaUrl(mpesa.url);
    setMpesaToken(mpesa.token);
    setMpesaConfigured(isMpesaConfigured());
  }, []);

  const handleExportData = () => {
    // Create CSV export of all sales
    const csvData = sales.map(sale => ({
      date: new Date(sale.timestamp).toLocaleDateString(),
      customer: sale.customer_id || 'Walk-in',
      // Exports present KES, not internal integer cents.
      total: centsToKes(sale.total_amount),
      payment: sale.payment_method,
      status: sale.status
    }));

    const csv = [
      ['Date', 'Customer', 'Total', 'Payment Method', 'Status'],
      ...csvData.map(row => [row.date, row.customer, row.total, row.payment, row.status])
    ].map(row => row.join(',')).join('\n');

    const blob = new Blob([csv], { type: 'text/csv' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wakulima-sales-${new Date().toISOString().split('T')[0]}.csv`;
    a.click();
    URL.revokeObjectURL(url);

    toast({
      title: "Export Complete",
      description: "Sales data has been downloaded as CSV",
    });
  };

  const getSyncStatusIcon = () => {
    if (!isOnline) return <WifiOff className="h-4 w-4" />;
    return <CheckCircle className="h-4 w-4" />;
  };

  const getSyncStatusColor = () => {
    if (!isOnline) return 'destructive';
    return 'default';
  };

  return (
    <div className="space-y-6">
      {/* Shop profile + tax */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <SettingsIcon className="h-5 w-5" />
            Shop Settings
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <Label htmlFor="tax-rate" className="text-xs text-muted-foreground">Tax rate (%)</Label>
              <Input
                id="tax-rate"
                type="number"
                min={0}
                max={100}
                step="0.01"
                value={taxRate}
                onChange={e => setTaxRateInput(e.target.value)}
              />
              <p className="text-xs text-muted-foreground mt-1">Added to the discounted subtotal on every sale.</p>
            </div>
            <div className="flex items-end">
              <Button size="sm" onClick={saveTaxRate}>Save tax rate</Button>
            </div>
          </div>
          <Separator />
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <Label htmlFor="biz-name" className="text-xs text-muted-foreground">Business name</Label>
              <Input id="biz-name" value={businessInfo.name} onChange={e => setBusinessInfoState({ ...businessInfo, name: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="biz-phone" className="text-xs text-muted-foreground">Phone</Label>
              <Input id="biz-phone" value={businessInfo.phone} onChange={e => setBusinessInfoState({ ...businessInfo, phone: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="biz-email" className="text-xs text-muted-foreground">Email</Label>
              <Input id="biz-email" value={businessInfo.email} onChange={e => setBusinessInfoState({ ...businessInfo, email: e.target.value })} />
            </div>
            <div>
              <Label htmlFor="biz-address" className="text-xs text-muted-foreground">Address</Label>
              <Input id="biz-address" value={businessInfo.address} onChange={e => setBusinessInfoState({ ...businessInfo, address: e.target.value })} />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={saveBusinessInfo}>Save business info</Button>
            {settingsMsg && <span className="text-xs text-muted-foreground">{settingsMsg}</span>}
          </div>
        </CardContent>
      </Card>

      {/* Failed sync queue (dead letter) */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center justify-between">
            <span className="flex items-center gap-2">
              <ShieldAlert className="h-5 w-5" />
              Failed sync queue
            </span>
            <Badge variant={deadLetters.length > 0 ? 'destructive' : 'secondary'}>
              {deadLetters.length} quarantined
            </Badge>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <p className="text-sm text-muted-foreground">
            Rows the sync server permanently refused. They are quarantined so they
            cannot block later sales; fix the cause (clock skew, unsupported value)
            and retry, or clear them once exported.
          </p>
          {deadMsg && <p className="text-xs text-muted-foreground">{deadMsg}</p>}
          {deadLetters.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing quarantined.</p>
          ) : (
            <div className="space-y-2">
              {deadLetters.map(entry => (
                <div key={entry.seq} className="rounded-md border p-3 text-sm space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium">
                      {entry.table} #{entry.record_id ?? entry.seq}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      seq {entry.seq} · {new Date(entry.at).toLocaleString()}
                    </span>
                  </div>
                  <p className="text-xs text-destructive break-all">{entry.error}</p>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => void retryOne(entry.seq)}>
                      Retry
                    </Button>
                  </div>
                </div>
              ))}
              <div className="flex flex-wrap gap-2 pt-1">
                <Button size="sm" variant="outline" onClick={() => void retryAll()}>
                  Requeue all
                </Button>
                <Button size="sm" variant="ghost" onClick={clearAllDead}>
                  Clear queue
                </Button>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* Sync Status */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2">
            <SettingsIcon className="h-5 w-5" />
            System Status
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {getSyncStatusIcon()}
              <span className="font-medium">Connection Status</span>
            </div>
            <Badge variant={getSyncStatusColor() as BadgeProps['variant']}>
              {isOnline ? 'Online' : 'Offline'}
            </Badge>
          </div>
          <p className="text-sm text-muted-foreground">
            All data is stored on this device. Sales work with or without internet.
          </p>

          {/* Data safety: persistence + last off-device backup */}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              <HardDrive className="h-4 w-4" />
              <span className="font-medium">Data Protection</span>
            </div>
            {storage === null ? (
              <Badge>Checking…</Badge>
            ) : storage.persisted ? (
              <Badge variant="success">Protected</Badge>
            ) : (
              <Badge variant="destructive">Eviction possible</Badge>
            )}
          </div>
          {storage !== null && (
            <p className="text-sm text-muted-foreground">
              {storage.persisted
                ? 'The browser will not delete your sales data to free space.'
                : 'The browser MAY delete all app data under storage pressure. Install the app as a PWA and reopen it to grant persistent storage.'}
              {storage.usageBytes !== null && storage.quotaBytes !== null && (
                <> Using {formatBytes(storage.usageBytes)} of {formatBytes(storage.quotaBytes)}.</>
              )}
            </p>
          )}
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2">
              {daysSinceLastOffDeviceBackup() === null ? <ShieldAlert className="h-4 w-4" /> : <ShieldCheck className="h-4 w-4" />}
              <span className="font-medium">Last off-device backup</span>
            </div>
            <Badge variant={daysSinceLastOffDeviceBackup() === null ? 'destructive' : 'secondary'}>
              {daysSinceLastOffDeviceBackup() === null
                ? 'Never'
                : `${daysSinceLastOffDeviceBackup()} day${daysSinceLastOffDeviceBackup() === 1 ? '' : 's'} ago`}
            </Badge>
          </div>

          <div className="flex gap-2">
            <Button 
              onClick={handleExportData}
              variant="outline"
            >
              <Download className="h-4 w-4 mr-2" />
              Export Sales CSV
            </Button>
          </div>

          {/* Fleet sync (ADR-002 §4): the 30s convergence loop with the shop
              sync server. Unconfigured stores do nothing — the till keeps
              selling; sync is a background convenience, never a gate. */}
          <Separator />
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="font-medium">Fleet sync (multi-till)</span>
              <Badge variant={
                syncStatus.state === 'ok' ? 'success'
                  : syncStatus.state === 'error' ? 'destructive'
                  : syncStatus.state === 'unconfigured' ? 'secondary' : 'default'
              }>
                {syncStatus.state === 'ok'
                  ? `synced${syncStatus.lastSyncAt ? ` ${new Date(syncStatus.lastSyncAt).toLocaleTimeString()}` : ''}`
                  : syncStatus.state === 'error'
                    ? 'error'
                    : syncStatus.state === 'syncing' ? 'syncing…'
                    : syncStatus.state === 'unconfigured' ? 'not configured' : 'idle'}
              </Badge>
            </div>
            {syncStatus.state === 'error' && syncStatus.lastError && (
              <p className="text-xs text-destructive mb-2">{syncStatus.lastError}</p>
            )}
            {syncStatus.deadLettered > 0 && (
              <p className="text-xs text-amber-600 mb-2">
                {syncStatus.deadLettered} record{syncStatus.deadLettered === 1 ? '' : 's'} were refused by the sync
                server and quarantined so they could not block later sales. They are listed under{' '}
                <code>wakulima-sync-dead-letter</code> in this browser's storage — keep a backup and fix the cause
                (usually a wrong clock or a value the server rejects) before re-entering them.
              </p>
            )}
            <p className="text-sm text-muted-foreground mb-2">
              Converges stock, credit ledgers, and history across every till on
              this shop's LAN. Selling never waits on it. Configure the URL
              printed when the shop admin mints this device's token
              (<code>POST /devices</code> against the sync server).
            </p>
            <div className="grid gap-2 sm:grid-cols-2 mb-2">
              <div>
                <Label htmlFor="sync-url" className="text-xs text-muted-foreground">Sync server URL</Label>
                <Input
                  id="sync-url"
                  placeholder="http://192.168.1.10:8788"
                  value={syncUrl}
                  onChange={e => setSyncUrl(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="sync-token" className="text-xs text-muted-foreground">Device token (minted once)</Label>
                <Input
                  id="sync-token"
                  type="password"
                  placeholder="wk_…"
                  value={syncToken}
                  onChange={e => setSyncToken(e.target.value)}
                />
              </div>
            </div>
            {syncMsg && <p className="text-xs mb-2 text-muted-foreground">{syncMsg}</p>}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  if (!syncUrl.trim() || !syncToken.trim()) {
                    setSyncMsg('Both URL and device token are required');
                    return;
                  }
                  configureSync(syncUrl, syncToken);
                  setSyncMsg('Sync configuration saved — first cycle will run shortly');
                  toast({ title: 'Sync configured', description: 'This till will converge with the shop fleet from the next cycle' });
                }}
              >
                Save
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={syncStatus.state === 'syncing' || !syncUrl.trim() || !syncToken.trim()}
                onClick={async () => {
                  configureSync(syncUrl, syncToken);
                  setSyncStatus(s => ({ ...s, state: 'syncing' }));
                  try {
                    const { pulled, pushed } = await runSyncNow();
                    setSyncMsg(`Pulled ${pulled}, pushed ${pushed} records`);
                  } catch (err) {
                    setSyncMsg(err instanceof Error ? err.message : String(err));
                  }
                }}
              >
                {syncStatus.state === 'syncing' ? 'Syncing…' : 'Sync now'}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  clearSyncConfig();
                  setSyncUrl('');
                  setSyncToken('');
                  setSyncMsg('Sync disabled on this device');
                }}
              >
                Disable
              </Button>
            </div>
          </div>

          {/* Off-device LAN backup receiver (ADR-001 Phase 2.1) */}
          <Separator />
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="font-medium">Off-device backup (shop network)</span>
              {lanLast ? (
                <Badge variant={lanStatus === 'failed' ? 'destructive' : 'success'}>
                  last push {new Date(lanLast).toLocaleString()}
                </Badge>
              ) : (
                <Badge variant="secondary">not yet pushed</Badge>
              )}
            </div>
            <p className="text-sm text-muted-foreground mb-2">
              Pushes a full snapshot to the backup computer on this shop's router.
              Works with zero internet. Run the receiver there: <code>node server/backup-server.mjs</code>.
              To pull a snapshot back on a replaced till, use Data Export &amp; Backup → Restore from the Backup Computer.
            </p>
            <div className="grid gap-2 sm:grid-cols-2 mb-2">
              <div>
                <Label htmlFor="lan-url" className="text-xs text-muted-foreground">Receiver URL</Label>
                <Input
                  id="lan-url"
                  placeholder="http://192.168.1.10:8787"
                  value={lanUrl}
                  onChange={e => setLanUrl(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="lan-token" className="text-xs text-muted-foreground">Backup token</Label>
                <Input
                  id="lan-token"
                  type="password"
                  placeholder="wakulima-lan"
                  value={lanToken}
                  onChange={e => setLanToken(e.target.value)}
                />
              </div>
            </div>
            {lanMessage && (
              <p className={`text-xs mb-2 ${lanStatus === 'failed' ? 'text-destructive' : 'text-muted-foreground'}`}>{lanMessage}</p>
            )}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  setLanBackupConfig(lanUrl, lanToken);
                  toast({ title: 'Saved', description: 'Backup receiver configuration stored on this device' });
                }}
              >
                Save
              </Button>
              <Button
                size="sm"
                disabled={lanStatus === 'pushing' || lanUrl.trim().length === 0}
                onClick={async () => {
                  setLanBackupConfig(lanUrl, lanToken);
                  setLanStatus('pushing');
                  setLanMessage('Pushing snapshot…');
                  const result = await pushToLanReceiver();
                  if (result.status === 'pushed') {
                    setLanStatus('ok');
                    setLanMessage(null);
                    setLanLast(result.at);
                    toast({ title: 'Backup pushed', description: 'A full copy now lives on the shop backup computer' });
                  } else if (result.status === 'failed') {
                    setLanStatus('failed');
                    setLanMessage(result.error);
                    toast({ title: 'Push failed', description: result.error, variant: 'destructive' });
                  } else {
                    setLanStatus('failed');
                    setLanMessage('No receiver URL configured');
                  }
                }}
              >
                {lanStatus === 'pushing' ? 'Pushing…' : 'Push backup now'}
              </Button>
            </div>
          </div>

          {/* M-Pesa Daraja bridge (STK push) */}
          <Separator />
          <div>
            <div className="flex items-center justify-between mb-2">
              <span className="font-medium">M-Pesa Daraja (STK push)</span>
              <Badge variant={mpesaConfigured ? 'success' : 'secondary'}>
                {mpesaConfigured ? 'configured' : 'manual code only'}
              </Badge>
            </div>
            <p className="text-sm text-muted-foreground mb-2">
              Optional. Lets the POS send a Safaricom payment prompt (STK push) to the customer's phone and fill in the
              confirmation code automatically. Run the bridge on the shop machine or a VPS with a public HTTPS callback
              URL: <code>node server/mpesa/daraja-server.mjs</code>. If it is not configured or the internet is down,
              the cashier enters the 10-character code from the M-Pesa SMS manually.
            </p>
            <div className="grid gap-2 sm:grid-cols-2 mb-2">
              <div>
                <Label htmlFor="mpesa-url" className="text-xs text-muted-foreground">Bridge URL</Label>
                <Input
                  id="mpesa-url"
                  placeholder="http://192.168.1.10:8789"
                  value={mpesaUrl}
                  onChange={e => setMpesaUrl(e.target.value)}
                />
              </div>
              <div>
                <Label htmlFor="mpesa-token" className="text-xs text-muted-foreground">API token (MPESA_API_TOKEN)</Label>
                <Input
                  id="mpesa-token"
                  type="password"
                  placeholder="shared with the bridge server"
                  value={mpesaToken}
                  onChange={e => setMpesaToken(e.target.value)}
                />
              </div>
            </div>
            {mpesaMsg && <p className="text-xs mb-2 text-muted-foreground">{mpesaMsg}</p>}
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="outline"
                onClick={() => {
                  try {
                    if (!mpesaUrl.trim() || !mpesaToken.trim()) {
                      setMpesaMsg('Both bridge URL and API token are required');
                      return;
                    }
                    configureMpesa(mpesaUrl, mpesaToken);
                    setMpesaConfigured(true);
                    setMpesaMsg('Saved. Reload the POS tab to see the Send M-Pesa request box.');
                    toast({ title: 'M-Pesa service configured', description: 'This till can now send STK push requests' });
                  } catch (err) {
                    setMpesaMsg(err instanceof Error ? err.message : 'Could not save M-Pesa settings');
                  }
                }}
              >
                Save
              </Button>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  try {
                    clearMpesaConfig();
                    setMpesaUrl('');
                    setMpesaToken('');
                    setMpesaConfigured(false);
                    setMpesaMsg('Disabled — cashiers will enter M-Pesa codes manually');
                  } catch (err) {
                    setMpesaMsg(err instanceof Error ? err.message : 'Could not disable M-Pesa service');
                  }
                }}
              >
                Disable
              </Button>
            </div>
          </div>
        </CardContent>
      </Card>

      <Separator />

      {/* Local till users & PINs */}
      <UserManager />

      <Separator />

      {/* Category Management */}
      <CategoryManager />

      <Separator />

      {/* System Info */}
      <Card>
        <CardHeader>
          <CardTitle>System Information</CardTitle>
        </CardHeader>
        <CardContent className="space-y-2">
          <div className="flex justify-between">
            <span>Total Sales:</span>
            <span className="font-mono">{sales.length}</span>
          </div>
          <div className="flex justify-between">
            <span>Total Revenue:</span>
            <span className="font-mono">{formatCurrency(activeSales(sales).reduce((sum, sale) => sum + sale.total_amount, 0))}</span>
          </div>
          <div className="flex justify-between">
            <span>App Version:</span>
            <span className="font-mono">1.0.0</span>
          </div>
          <div className="flex justify-between">
            <span>Install as App:</span>
            <Button size="sm" variant="outline" onClick={() => {
              // VitePWA (autoUpdate) registers the service worker in production
              // builds; there is no hand-rolled /sw.js anymore. Service workers
              // are also secure-context only, so a production build served over
              // http on a LAN address can never install either.
              if (!window.isSecureContext) {
                toast({
                  title: "Install needs https",
                  description: "Service workers only run on https:// or localhost — over http on a LAN address the app can't be installed or cached for offline use",
                  variant: "destructive"
                });
              } else if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
                toast({
                  title: "App Ready",
                  description: "You can now install this app on your device from your browser menu",
                });
              } else {
                toast({
                  title: "Production build required",
                  description: "Run npm run build and serve the dist/ folder, then the app can be installed",
                });
              }
            }}>
              Enable PWA
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
};