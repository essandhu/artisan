import { useState } from "react";

import { ExportButton } from "./export-button.tsx";

interface Order {
  number: number;
  customer: string;
}

const orders: Order[] = Array.from({ length: 60 }, (_, i) => ({
  number: 1000 + i,
  customer: `Customer ${String(i + 1)}`,
}));

/** Stands in for an app that an agent is changing. The tests pick elements of it. */
export function OrdersPage() {
  const [exports, setExports] = useState(0);
  return (
    <main>
      <h1>Orders</h1>
      <ExportButton
        onExport={() => {
          setExports(exports + 1);
        }}
      />
      <p>Exported {exports} times</p>
      <label>
        Search <input placeholder="Customer" defaultValue="typed by a person" />
      </label>
      <ul>
        {orders.map(({ number, customer }) => (
          <li key={number}>{customer}</li>
        ))}
      </ul>
    </main>
  );
}
