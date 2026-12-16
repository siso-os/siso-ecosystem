// Orders list: renders what it is given; loading lives in the client module.
import type { Order } from '@acme/contract';

export function OrdersView(props: { readonly orders: readonly Order[] }): JSX.Element {
  return (
    <ul>
      {props.orders.map((o) => (
        <li key={o.orderId}>{o.orderId}</li>
      ))}
    </ul>
  );
}
