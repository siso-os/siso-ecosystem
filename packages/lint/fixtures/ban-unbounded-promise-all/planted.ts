// Planted: fan-out sized by the input.
export const all = (ids: string[], go: (id: string) => Promise<void>): Promise<void[]> => Promise.all(ids.map(go));
