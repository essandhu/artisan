import { apiAddresses, DEFAULT_API_PORT, type ApiAddresses } from "@artisan/core";

/** Where the control plane is. Only the server of the web app knows, so its pages pass it on. */
export const controlPlane = (): ApiAddresses =>
  apiAddresses(Number(process.env.ARTISAN_API_PORT) || DEFAULT_API_PORT);
