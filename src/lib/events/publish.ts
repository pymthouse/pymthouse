/**
 * Publishing commands from the web app (docs/adr-money-events.md, "Producers").
 *
 * The web app runs on Vercel and cannot reach Kafka on Railway's private network, so it posts each command to
 * the settlement producer's `POST /requests/pymthouse`, which answers 200 only once Kafka has it. A post that
 * fails throws {@link CommandPublishError}: the caller fails its own request, so Stripe redelivers or the
 * operator repeats, and every write before the post is idempotent. The worker publishes to Kafka directly.
 */
import type { Command } from "@/lib/events/command";

export type CommandPublisher = (commands: readonly Command[]) => Promise<void>;

export class CommandPublishError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CommandPublishError";
  }
}

const POST_TIMEOUT_MS = 5_000;

type Ingress = { url: string; secret: string };

function ingressConfig(): Ingress {
  const url = process.env.SETTLEMENT_COMMAND_URL?.trim();
  const secret = process.env.SETTLEMENT_COMMAND_SECRET?.trim();
  if (!url || !secret) {
    throw new CommandPublishError("SETTLEMENT_COMMAND_URL and SETTLEMENT_COMMAND_SECRET must be set to publish commands");
  }
  return { url, secret };
}

async function postCommand(command: Command, ingress: Ingress, fetcher: typeof fetch): Promise<void> {
  let response: Response;
  try {
    response = await fetcher(ingress.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${ingress.secret}` },
      body: JSON.stringify(command),
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new CommandPublishError(`${command.type} ${command.id} not published: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!response.ok) {
    throw new CommandPublishError(`${command.type} ${command.id} not published: the settlement producer answered ${response.status}`);
  }
}

/** A publisher that posts each command to the settlement producer. */
export function settlementIngressPublisher(fetcher: typeof fetch = fetch): CommandPublisher {
  return async (commands) => {
    if (commands.length === 0) return;
    const ingress = ingressConfig();
    await Promise.all(commands.map((command) => postCommand(command, ingress, fetcher)));
  };
}

/** Publish commands from the web app. Throws {@link CommandPublishError} unless every one is durable. */
export const publishCommands: CommandPublisher = settlementIngressPublisher();
