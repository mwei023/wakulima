// Local-first app constants. No backend, no env config.
// Data lives in IndexedDB (Dexie); session in localStorage.

export const STORE_ID = 'main-store';
export const STORE_NAME = 'Main Store';
export const STORE_LOCATION = 'Kiserian, Kajiado County, Kenya';

export interface LocalUser {
  id: string;
  email: string;
  full_name: string;
  role: 'owner' | 'admin' | 'manager' | 'cashier';
}
