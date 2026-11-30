import "./load-env-first";
import { setTimeout as sleep } from "node:timers/promises";
import { closeDb } from "@/db/index";
import { deliverNextPaymentEvent } from "@/lib/payment-notifications/delivery";
import { signingRoot } from "@/lib/payment-notifications/webhook";

async function main() {
  const root = signingRoot();
  let stopping = false;
  process.once("SIGTERM", () => { stopping = true; });
  process.once("SIGINT", () => { stopping = true; });
  while (!stopping) {
    if (!await deliverNextPaymentEvent(undefined, root)) await sleep(1000);
  }
}

main().catch(() => {
  console.error("Payment delivery worker stopped. Check its database connection and signing configuration.");
  process.exitCode = 1;
}).finally(() => closeDb());
