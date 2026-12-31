export interface Shop {
  id: string;
  name: string;
}

export interface AppUser {
  id: string;
  email: string;
  full_name: string;
  role: 'admin' | 'cashier';
}

export interface Session {
  user: AppUser;
  shop: Shop;
}

export interface Invite {
  token: string;
  email: string;
  role: AppUser['role'];
  expires_at: string;
}
