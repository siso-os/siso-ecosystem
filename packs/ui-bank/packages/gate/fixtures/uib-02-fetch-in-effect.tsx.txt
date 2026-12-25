import { useEffect, useState } from "react";

export function OrdersPanel() {
  const [orders, setOrders] = useState<unknown[]>([]);
  useEffect(() => {
    fetch("/api/orders")
      .then((res) => res.json())
      .then(setOrders);
  }, []);
  return <div className="p-4">{orders.length} orders</div>;
}
