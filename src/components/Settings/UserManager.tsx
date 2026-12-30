import { useEffect, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/hooks/use-toast';
import { createAuditLog } from '@/lib/auditLog';
import {
  createLocalUser,
  deleteLocalUser,
  getSession,
  listLocalUsers,
  resetLocalPin,
} from '@/lib/auth';
import type { LocalUser } from '@/lib/backend';
import { UserPlus, KeyRound, Trash2, Users } from 'lucide-react';

export function UserManager() {
  const [users, setUsers] = useState<LocalUser[]>([]);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<'cashier' | 'admin'>('cashier');
  const [pin, setPin] = useState('');
  const [resetTarget, setResetTarget] = useState<string | null>(null);
  const [newPin, setNewPin] = useState('');
  const current = getSession();

  const refresh = () => setUsers(listLocalUsers());
  useEffect(() => {
    refresh();
  }, []);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const created = createLocalUser({ full_name: name, email, role, pin });
      refresh();
      setName('');
      setEmail('');
      setRole('cashier');
      setPin('');
      await createAuditLog({ action: 'CREATE_USER', table_name: 'users', record_id: created.id, new_values: { full_name: name, email, role } });
      toast({ title: 'User added', description: 'They can now unlock the till with their PIN' });
    } catch (err) {
      toast({
        title: 'Could not add user',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
  };

  const handleReset = async (userId: string) => {
    try {
      resetLocalPin(userId, newPin);
      setResetTarget(null);
      setNewPin('');
      await createAuditLog({ action: 'RESET_PIN', table_name: 'users', record_id: userId, new_values: { reset: true } });
      toast({ title: 'PIN updated' });
    } catch (err) {
      toast({
        title: 'Could not update PIN',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
  };

  const handleDelete = async (userId: string) => {
    try {
      deleteLocalUser(userId);
      refresh();
      await createAuditLog({ action: 'DELETE_USER', table_name: 'users', record_id: userId });
      toast({ title: 'User removed' });
    } catch (err) {
      toast({
        title: 'Could not remove user',
        description: err instanceof Error ? err.message : 'Unknown error',
        variant: 'destructive',
      });
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Users className="h-5 w-5" />
          Users &amp; PINs
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="space-y-2">
          {users.map(user => (
            <div key={user.id} className="rounded-md border p-3 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="font-medium">
                    {user.full_name}
                    {current?.id === user.id && (
                      <span className="ml-2 text-xs text-muted-foreground">(you)</span>
                    )}
                  </p>
                  <p className="text-xs text-muted-foreground">{user.email}</p>
                </div>
                <div className="flex items-center gap-2">
                  <Badge variant={user.role === 'admin' ? 'default' : 'secondary'} className="capitalize">
                    {user.role}
                  </Badge>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      setResetTarget(resetTarget === user.id ? null : user.id);
                      setNewPin('');
                    }}
                  >
                    <KeyRound className="h-3 w-3 mr-1" />
                    Reset PIN
                  </Button>
                  {current?.id !== user.id && (
                    <Button size="sm" variant="ghost" onClick={() => handleDelete(user.id)}>
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  )}
                </div>
              </div>
              {resetTarget === user.id && (
                <div className="flex flex-wrap items-end gap-2">
                  <div>
                    <Label htmlFor={`new-pin-${user.id}`} className="text-xs">New PIN (4-8 digits)</Label>
                    <Input
                      id={`new-pin-${user.id}`}
                      type="password"
                      inputMode="numeric"
                      maxLength={8}
                      value={newPin}
                      onChange={e => setNewPin(e.target.value.replace(/\D/g, ''))}
                      className="w-40"
                    />
                  </div>
                  <Button size="sm" onClick={() => handleReset(user.id)} disabled={newPin.length < 4}>
                    Save PIN
                  </Button>
                </div>
              )}
            </div>
          ))}
        </div>

        <form onSubmit={handleAdd} className="space-y-3 rounded-md border p-3">
          <p className="font-medium flex items-center gap-2">
            <UserPlus className="h-4 w-4" />
            Add user
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="new-user-name">Full Name</Label>
              <Input id="new-user-name" value={name} onChange={e => setName(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="new-user-email">Email</Label>
              <Input id="new-user-email" type="email" value={email} onChange={e => setEmail(e.target.value)} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="new-user-role">Role</Label>
              <select
                id="new-user-role"
                value={role}
                onChange={e => setRole(e.target.value as 'cashier' | 'admin')}
                className="flex h-10 w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
              >
                <option value="cashier">Cashier</option>
                <option value="admin">Admin</option>
              </select>
            </div>
            <div className="space-y-1">
              <Label htmlFor="new-user-pin">PIN (4-8 digits)</Label>
              <Input
                id="new-user-pin"
                type="password"
                inputMode="numeric"
                maxLength={8}
                value={pin}
                onChange={e => setPin(e.target.value.replace(/\D/g, ''))}
              />
            </div>
          </div>
          <Button type="submit" size="sm" disabled={!name.trim() || !email.trim() || pin.length < 4}>
            Add User
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
