import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { useAuth } from '@/hooks/useAuth';
import { createLocalUser, listLocalUsers } from '@/lib/auth';
import { recoverShop, defaultServerUrl } from '@/lib/recovery';
import type { LocalUser } from '@/lib/backend';
import { Leaf } from 'lucide-react';

export default function Auth() {
  const navigate = useNavigate();
  const { signInWithPin, needsSetup } = useAuth();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // First-run admin setup
  const [adminName, setAdminName] = useState('Store Admin');
  const [adminEmail, setAdminEmail] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');

  // Normal login: pick a profile, then enter its PIN
  const [users] = useState<LocalUser[]>(() => listLocalUsers());
  const [selectedUser, setSelectedUser] = useState<LocalUser | null>(() => listLocalUsers()[0] ?? null);
  const [loginPin, setLoginPin] = useState('');

  // Fresh-device recovery from the shop server (replacement phone/PC)
  const [showRecovery, setShowRecovery] = useState(false);
  const [serverUrl, setServerUrl] = useState(() => defaultServerUrl());
  const [recoveryCode, setRecoveryCode] = useState('');
  const [deviceName, setDeviceName] = useState('');
  const [recoverStatus, setRecoverStatus] = useState<string | null>(null);

  const handleSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!/^\d{4,8}$/.test(pin)) {
      setError('PIN must be 4-8 digits');
      return;
    }
    if (pin !== confirmPin) {
      setError('PINs do not match');
      return;
    }
    setLoading(true);
    try {
      const admin = createLocalUser({
        full_name: adminName,
        email: adminEmail,
        role: 'admin',
        pin,
      });
      const result = await signInWithPin(admin.id, pin);
      if (!result.ok) {
        setError((result as { ok: false; error: string }).error);
        return;
      }
      navigate('/app');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create admin account');
    } finally {
      setLoading(false);
    }
  };

  const handleRecover = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setRecoverStatus(null);
    setLoading(true);
    try {
      const result = await recoverShop({ serverUrl, code: recoveryCode, deviceName });
      setRecoverStatus(
        `Shop restored: ${result.users} user${result.users === 1 ? '' : 's'}, ${result.products} products, ` +
        `${result.customers} customers, ${result.sales} sales. Loading login…`,
      );
      if (result.warning) setError(result.warning);
      // Users were written to local storage; reload so the login screen reads them.
      window.setTimeout(() => window.location.reload(), result.warning ? 2500 : 400);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not recover the shop');
      setLoading(false);
    }
  };

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!selectedUser) {
      setError('Select a profile');
      return;
    }
    setLoading(true);
    try {
      const result = await signInWithPin(selectedUser.id, loginPin);
      if (!result.ok) {
        setError((result as { ok: false; error: string }).error);
        setLoginPin('');
        return;
      }
      navigate('/app');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gradient-to-br from-background to-muted p-4">
      <Card className="w-full max-w-md">
        <CardHeader className="text-center">
          <div className="flex items-center justify-center gap-2 mb-4">
            <Leaf className="h-8 w-8 text-primary" />
            <span className="text-2xl font-bold">Wakulima Agrovet</span>
          </div>
          <CardTitle>{needsSetup || users.length === 0 ? 'Set up your till' : 'Unlock till'}</CardTitle>
          <CardDescription>
            {needsSetup || users.length === 0
              ? 'Create the admin account for this till. The PIN protects pricing, voids, reports and backups.'
              : 'Choose your profile and enter your PIN.'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          {needsSetup || users.length === 0 ? (
            showRecovery ? (
              <form onSubmit={handleRecover} className="space-y-4">
                <p className="text-sm text-muted-foreground">
                  Replacing a phone or PC? Enter the shop recovery code from the shop owner. The app downloads the
                  latest shop backup, then you log in with your existing PIN.
                </p>
                <div className="space-y-2">
                  <Label htmlFor="recover-server">Shop server URL</Label>
                  <Input
                    id="recover-server"
                    value={serverUrl}
                    onChange={e => setServerUrl(e.target.value)}
                    placeholder="https://shop.example.com"
                    disabled={loading}
                    autoCapitalize="none"
                    autoCorrect="off"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="recover-code">Shop recovery code</Label>
                  <Input
                    id="recover-code"
                    type="password"
                    value={recoveryCode}
                    onChange={e => setRecoveryCode(e.target.value)}
                    disabled={loading}
                    autoComplete="off"
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="recover-device">This device's name</Label>
                  <Input
                    id="recover-device"
                    value={deviceName}
                    onChange={e => setDeviceName(e.target.value)}
                    placeholder="e.g. Counter phone"
                    disabled={loading}
                  />
                </div>
                {recoverStatus && <p role="status" className="text-sm text-primary">{recoverStatus}</p>}
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <Button type="submit" className="w-full" disabled={loading || !recoveryCode.trim() || !deviceName.trim()}>
                  {loading ? 'Restoring shop…' : 'Restore shop and continue'}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  className="w-full"
                  disabled={loading}
                  onClick={() => { setShowRecovery(false); setError(null); setRecoverStatus(null); }}
                >
                  Back to setup
                </Button>
              </form>
            ) : (
            <>
            <form onSubmit={handleSetup} className="space-y-4">
              <div className="space-y-2">
                <Label htmlFor="setup-name">Full Name</Label>
                <Input
                  id="setup-name"
                  value={adminName}
                  onChange={e => setAdminName(e.target.value)}
                  disabled={loading}
                  autoComplete="name"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="setup-email">Email</Label>
                <Input
                  id="setup-email"
                  type="email"
                  value={adminEmail}
                  onChange={e => setAdminEmail(e.target.value)}
                  placeholder="admin@wakulima.local"
                  disabled={loading}
                  autoComplete="email"
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="setup-pin">PIN (4-8 digits)</Label>
                <Input
                  id="setup-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  maxLength={8}
                  value={pin}
                  onChange={e => setPin(e.target.value.replace(/\D/g, ''))}
                  disabled={loading}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="setup-confirm-pin">Confirm PIN</Label>
                <Input
                  id="setup-confirm-pin"
                  type="password"
                  inputMode="numeric"
                  autoComplete="new-password"
                  maxLength={8}
                  value={confirmPin}
                  onChange={e => setConfirmPin(e.target.value.replace(/\D/g, ''))}
                  disabled={loading}
                />
              </div>
              {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
              <Button type="submit" className="w-full" disabled={loading}>
                {loading ? 'Creating...' : 'Create Admin Account'}
              </Button>
            </form>
            <Button
              type="button"
              variant="outline"
              className="w-full mt-3"
              disabled={loading}
              onClick={() => { setShowRecovery(true); setError(null); }}
            >
              Replacing a device? Recover shop from server
            </Button>
            </>
            )
          ) : (
            <div className="space-y-4">
              <div className="space-y-2">
                <Label>Profile</Label>
                <div className="grid gap-2">
                  {users.map(user => (
                    <Button
                      key={user.id}
                      type="button"
                      variant={selectedUser?.id === user.id ? 'default' : 'outline'}
                      className="w-full justify-between"
                      onClick={() => {
                        setSelectedUser(user);
                        setLoginPin('');
                        setError(null);
                      }}
                    >
                      <span>{user.full_name}</span>
                      <span className="text-xs opacity-80 capitalize">{user.role}</span>
                    </Button>
                  ))}
                </div>
              </div>
              <form onSubmit={handleLogin} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor="login-pin">PIN</Label>
                  <Input
                    id="login-pin"
                    type="password"
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={8}
                    value={loginPin}
                    onChange={e => setLoginPin(e.target.value.replace(/\D/g, ''))}
                    disabled={loading || !selectedUser}
                    autoFocus
                  />
                </div>
                {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
                <Button type="submit" className="w-full" disabled={loading || !selectedUser || loginPin.length === 0}>
                  {loading ? 'Unlocking...' : 'Unlock'}
                </Button>
              </form>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
