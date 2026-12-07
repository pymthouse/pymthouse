export type OwnerPaidUpgradeErrorCode =
  | "payment_method_required"
  | "openmeter_unavailable"
  | "no_subscription"
  | "confirm_required"
  | "tier_unavailable"
  | "upgrade_in_progress"
  | "upgrade_failed"
  | "subscription_conflict"
  | "wallet_moved";

/** Map Owner Paid upgrade error codes to HTTP status codes. */
export function ownerPaidUpgradeHttpStatus(
  code: OwnerPaidUpgradeErrorCode,
): number {
  switch (code) {
    case "payment_method_required":
      return 402;
    case "openmeter_unavailable":
      return 503;
    case "no_subscription":
      return 404;
    case "upgrade_in_progress":
    case "subscription_conflict":
    case "wallet_moved":
      return 409;
    case "confirm_required":
    case "tier_unavailable":
      return 400;
    default:
      return 400;
  }
}
