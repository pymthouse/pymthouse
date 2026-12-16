import SandboxGrantCheckout from "./SandboxGrantCheckout";

/** Marks the page as test mode, and holds the only test-mode action. */
export default function SandboxStrip(props: Readonly<{
  appId: string;
  canManageBilling: boolean;
  usesTestKey: boolean;
}>) {
  const { appId, canManageBilling, usesTestKey } = props;
  return (
    <section className="rounded-xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm">
      <p className="text-amber-200">
        Sandbox: your users pay with test cards. PymtHouse still bills you for
        network usage as normal.
      </p>
      {canManageBilling ? (
        <details className="mt-1">
          <summary className="w-fit cursor-pointer text-xs text-amber-300/90 hover:text-amber-200">
            Add sandbox credit
          </summary>
          <div className="mt-3">
            <SandboxGrantCheckout appId={appId} usesTestKey={usesTestKey} />
          </div>
        </details>
      ) : null}
    </section>
  );
}
