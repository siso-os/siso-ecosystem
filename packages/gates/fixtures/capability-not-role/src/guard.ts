// Planted: authorizes on a role name.
export const canRefund = (user: { role: string }): boolean => user.role === 'admin';
