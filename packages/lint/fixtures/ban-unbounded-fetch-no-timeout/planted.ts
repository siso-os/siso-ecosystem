// Planted: an outbound call with no deadline.
export const get = (url: string): Promise<Response> => fetch(url);
