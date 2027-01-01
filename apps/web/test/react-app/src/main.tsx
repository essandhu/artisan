import { createRoot } from "react-dom/client";

import { OrdersPage } from "./orders-page.tsx";

const root = document.getElementById("root");
if (root) createRoot(root).render(<OrdersPage />);
