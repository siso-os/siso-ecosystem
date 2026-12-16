// Planted: reaches into the orders slice past its door, and into another process root.
import { send } from '../orders/orders.shell.ts';
import { user } from '../../api/users/users.store.ts';
export const bill = (): string => { send(); return user.id; };
