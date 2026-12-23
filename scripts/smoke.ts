import { poppy, type PoppyOptions } from "authjs-poppy";

const options: PoppyOptions = { organization: { name: "Shop", domain: "shop.example" } };
const request = new Request("https://shop.example/.well-known/poppy.json");
export const discovery = poppy(options);
export const { express } = discovery;
const response = discovery.fetch(request);
if (response?.status !== 200 || (await response.json()).organization.domain !== "shop.example")
  throw new Error("Invalid ESM discovery response");
