import { and, eq } from "drizzle-orm";

import { db } from "@/db/index";
import { plans } from "@/db/schema";
import { assertOpenMeterBalanceApp } from "@/lib/clearinghouse/authority";
import { getOrCreateStarterPlan } from "@/lib/starter-default-plan";
import { planDisplayNameWithStarter } from "@/lib/starter-default-plan-display";
import { getHostedAdminClient, isHostedAdminClientAvailable } from "./admin-client";
import {
  AppUserOwnerWalletMutationError,
  assertAppUserRetailBillingSubject,
  rejectOwnerWireRetailSubject,
} from "./billing-identity";
import { ensureOpenMeterCustomerForAppUser } from "./customers";
import {
  cancelKonnectSubscription,
  changeKonnectSubscription,
  deleteKonnectSubscription,
  estimateNextBillingCycleIso,
  konnectSubscriptionBillingAnchorIso,
  readKonnectSubscriptionActiveWindow,
  restoreKonnectSubscription,
  type SubscriptionChangeTiming,
  unscheduleKonnectSubscriptionCancelation,
} from "./konnect-subscriptions";
import { buildOpenMeterPlanKey } from "./plan-naming";
import { isOwnerStarterPlanKey } from "./owner-starter-key";
import {
  listOpenMeterSubscriptionsForCustomer,
  pickAppUserSubscriptionToReport,
  resolveLocalPlanIdFromOpenMeterSubscription,
  type OpenMeterSubscriptionView,
} from "./subscription-read";
import {
  classifySubscriptions,
  clearScheduledBeforeMutation,
  isCanceledSubscriptionStatus,
  isKonnectScheduledChangeForbidden,
  isLiveSubscriptionStatus,
  isOccupyingCanceledSubscription,
  listScheduledSubscriptionIds,
  resolveResumeTarget,
  type StarterMatcher,
} from "./subscription-state";

export type AppUserSubscriptionCancelErrorCode =
  | "confirm_required"
  | "openmeter_unavailable"
  | "owner_wallet_not_app_user"
  | "no_subscription"
  | "already_starter"
  | "already_scheduled"
  | "cancel_failed";

export class AppUserSubscriptionCancelError extends Error {
  readonly code: AppUserSubscriptionCancelErrorCode;

  constructor(
    code: AppUserSubscriptionCancelErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppUserSubscriptionCancelError";
    this.code = code;
  }
}

export type AppUserSubscriptionCancelResult = {
  subscriptionId: string;
  planId: string | null;
  planKey: string | null;
  scheduledPlanKey: string | null;
  effectiveAt: string | null;
  alreadyStarter?: boolean;
  alreadyScheduled?: boolean;
};

export type AppUserSubscriptionResumeErrorCode =
  | "confirm_required"
  | "openmeter_unavailable"
  | "owner_wallet_not_app_user"
  | "nothing_to_resume"
  | "resume_failed";

export class AppUserSubscriptionResumeError extends Error {
  readonly code: AppUserSubscriptionResumeErrorCode;

  constructor(
    code: AppUserSubscriptionResumeErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppUserSubscriptionResumeError";
    this.code = code;
  }
}

export type AppUserSubscriptionResumeResult = {
  resumed: true;
  subscriptionId: string;
  planId: string | null;
  planKey: string | null;
};

export type AppUserPendingCancel = {
  subscriptionId: string;
  planId: string | null;
  planKey: string | null;
  planName: string | null;
  effectiveAt: string | null;
};

function assertConfirm(
  confirm: boolean | undefined,
  message: string,
  ErrorClass:
    | typeof AppUserSubscriptionCancelError
    | typeof AppUserSubscriptionResumeError,
  code: "confirm_required",
): void {
  if (confirm !== true) {
    throw new ErrorClass(code, message);
  }
}

function mapOwnerWalletMutationError(
  err: unknown,
  ErrorClass:
    | typeof AppUserSubscriptionCancelError
    | typeof AppUserSubscriptionResumeError,
): never {
  if (err instanceof AppUserOwnerWalletMutationError) {
    throw new ErrorClass("owner_wallet_not_app_user", err.message);
  }
  throw err;
}

/** @deprecated Use isLiveSubscriptionStatus — scheduled is NOT live. */
export function isAppUserLiveSubscriptionStatus(status: string): boolean {
  return isLiveSubscriptionStatus(status);
}

export function isAppUserCanceledSubscriptionStatus(status: string): boolean {
  return isCanceledSubscriptionStatus(status);
}

export function isAppUserStarterSubscription(
  sub: OpenMeterSubscriptionView,
  starterPlanKey: string,
  starterOpenMeterPlanId: string | null,
): boolean {
  if (isOwnerStarterPlanKey(sub.planKey)) return true;
  if (sub.planKey && sub.planKey === starterPlanKey) return true;
  if (starterOpenMeterPlanId && sub.planId === starterOpenMeterPlanId) {
    return true;
  }
  return false;
}

function appUserStarterMatcher(
  starterPlanKey: string,
  starterOpenMeterPlanId: string | null,
): StarterMatcher {
  return (sub) =>
    isAppUserStarterSubscription(sub, starterPlanKey, starterOpenMeterPlanId);
}

export type AppUserCancelTargets = {
  livePaid: OpenMeterSubscriptionView | undefined;
  scheduledPaid: OpenMeterSubscriptionView | undefined;
  canceledPaid: OpenMeterSubscriptionView | undefined;
  liveStarter: OpenMeterSubscriptionView | undefined;
  scheduledStarter: OpenMeterSubscriptionView | undefined;
  scheduledIds: string[];
};

/** Classify listed OM subscriptions for cancel / pending-cancel decisions. */
export function pickAppUserCancelTargets(
  listed: OpenMeterSubscriptionView[],
  starterPlanKey: string,
  starterOpenMeterPlanId: string | null,
): AppUserCancelTargets {
  return classifySubscriptions(
    listed,
    appUserStarterMatcher(starterPlanKey, starterOpenMeterPlanId),
  );
}

/**
 * Resolve which subscription to unschedule/restore for a pending cancel.
 *
 * Scoped to the subscription the GET reports, using that same selection so the
 * two cannot drift apart. A cancel left on a row the user has already switched
 * away from is history the caller can neither see nor act on, so resume answers
 * `nothing_to_resume` instead of attempting a restore Konnect rejects and
 * reporting that business state as a 502.
 */
export function resolveAppUserResumeTarget(
  listed: OpenMeterSubscriptionView[],
  starterPlanKey: string,
  starterOpenMeterPlanId: string | null,
): {
  target: OpenMeterSubscriptionView;
  scheduledStarter: OpenMeterSubscriptionView | undefined;
  livePaid: OpenMeterSubscriptionView | undefined;
} | null {
  const isStarter = appUserStarterMatcher(
    starterPlanKey,
    starterOpenMeterPlanId,
  );
  const resume = resolveResumeTarget(listed, isStarter);
  if (!resume) {
    return null;
  }
  const reported = pickAppUserSubscriptionToReport(listed, isStarter);
  return reported?.id === resume.target.id ? resume : null;
}

/**
 * Sync pending-cancel view for the subscription being reported.
 * A pending cancel belongs to one subscription, so it is only derived from the
 * row the caller is returning — a superseded row from a plan the user already
 * left must never advertise a cancellation the resume endpoint would reject.
 */
export function deriveAppUserPendingCancel(input: {
  subscription: OpenMeterSubscriptionView;
  planId: string | null;
  planName: string | null;
}): AppUserPendingCancel | null {
  if (!isOccupyingCanceledSubscription(input.subscription)) {
    return null;
  }
  return {
    subscriptionId: input.subscription.id,
    planId: input.planId,
    planKey: input.subscription.planKey,
    planName: input.planName,
    effectiveAt: input.subscription.activeTo,
  };
}

async function loadStarterKeys(clientId: string): Promise<{
  starterPlanKey: string;
  starterOpenMeterPlanId: string | null;
  starterLocalPlanId: string;
}> {
  const starter = await getOrCreateStarterPlan(clientId);
  return {
    starterPlanKey: buildOpenMeterPlanKey(clientId, starter.id),
    starterOpenMeterPlanId: starter.openmeterPlanId?.trim() || null,
    starterLocalPlanId: starter.id,
  };
}

/** DELETE a not-yet-started paid plan (Konnect forbids /cancel on `scheduled`). */
async function cancelScheduledOnlyPaid(input: {
  clientId: string;
  scheduledPaid: OpenMeterSubscriptionView;
}): Promise<AppUserSubscriptionCancelResult> {
  try {
    await deleteKonnectSubscription({ subscriptionId: input.scheduledPaid.id });
  } catch (err) {
    console.error("App-user scheduled subscription delete failed", err);
    throw new AppUserSubscriptionCancelError(
      "cancel_failed",
      "Could not cancel the scheduled subscription",
    );
  }
  const planId = await resolveLocalPlanIdFromOpenMeterSubscription(
    input.clientId,
    input.scheduledPaid,
  );
  return {
    subscriptionId: input.scheduledPaid.id,
    planId,
    planKey: input.scheduledPaid.planKey,
    scheduledPlanKey: null,
    effectiveAt: input.scheduledPaid.activeFrom ?? new Date().toISOString(),
  };
}

/**
 * Early exits when there is no live paid plan: already on Starter, cancel
 * already scheduled, or nothing to cancel.
 */
async function cancelWhenNoLivePaid(input: {
  clientId: string;
  liveStarter: OpenMeterSubscriptionView | undefined;
  canceledPaid: OpenMeterSubscriptionView | undefined;
  starterLocalPlanId: string;
  starterPlanKey: string;
}): Promise<AppUserSubscriptionCancelResult> {
  if (input.liveStarter) {
    return {
      subscriptionId: input.liveStarter.id,
      planId: input.starterLocalPlanId,
      planKey: input.liveStarter.planKey,
      scheduledPlanKey: input.liveStarter.planKey,
      effectiveAt: null,
      alreadyStarter: true,
    };
  }
  if (input.canceledPaid) {
    const planId = await resolveLocalPlanIdFromOpenMeterSubscription(
      input.clientId,
      input.canceledPaid,
    );
    return {
      subscriptionId: input.canceledPaid.id,
      planId,
      planKey: input.canceledPaid.planKey,
      scheduledPlanKey: input.starterPlanKey,
      effectiveAt: input.canceledPaid.activeTo,
      alreadyScheduled: true,
    };
  }
  throw new AppUserSubscriptionCancelError(
    "no_subscription",
    "No active subscription to cancel",
  );
}

async function assertLivePaidCancelable(input: {
  clientId: string;
  livePaid: OpenMeterSubscriptionView;
  starterPlanKey: string;
  starterOpenMeterPlanId: string | null;
}): Promise<string | null> {
  if (
    isAppUserStarterSubscription(
      input.livePaid,
      input.starterPlanKey,
      input.starterOpenMeterPlanId,
    )
  ) {
    throw new AppUserSubscriptionCancelError(
      "already_starter",
      "Starter plans cannot be canceled",
    );
  }
  const localPlanId = await resolveLocalPlanIdFromOpenMeterSubscription(
    input.clientId,
    input.livePaid,
  );
  if (!localPlanId) {
    return null;
  }
  const rows = await db
    .select({ isStarterDefault: plans.isStarterDefault })
    .from(plans)
    .where(and(eq(plans.id, localPlanId), eq(plans.clientId, input.clientId)))
    .limit(1);
  if (rows[0]?.isStarterDefault) {
    throw new AppUserSubscriptionCancelError(
      "already_starter",
      "Starter plans cannot be canceled",
    );
  }
  return localPlanId;
}

/**
 * Schedule or immediately apply cancel for a live paid subscription.
 * Exported for unit tests of immediate `/change`-to-Starter vs CAPE paths.
 */
export async function scheduleLivePaidCancel(input: {
  livePaid: OpenMeterSubscriptionView;
  localPlanId: string | null;
  starterPlanKey: string;
  starterLocalPlanId: string;
  starterOpenMeterPlanId: string | null;
  timing: SubscriptionChangeTiming;
  customerId: string;
}): Promise<AppUserSubscriptionCancelResult> {
  // Immediate: /change onto Starter so the customer is never left without a
  // subscription slot (cancel-then-create can fail between the two calls).
  if (input.timing === "immediate") {
    const starterPlanId = input.starterOpenMeterPlanId?.trim();
    if (!starterPlanId) {
      throw new AppUserSubscriptionCancelError(
        "cancel_failed",
        "Starter plan is not synced to OpenMeter",
      );
    }
    try {
      const changed = await changeKonnectSubscription({
        subscriptionId: input.livePaid.id,
        customerId: input.customerId,
        planId: starterPlanId,
        timing: "immediate",
      });
      const subscriptionId =
        changed.next?.id?.trim() ||
        changed.current?.id?.trim() ||
        input.livePaid.id;
      return {
        subscriptionId,
        planId: input.starterLocalPlanId,
        planKey: input.starterPlanKey,
        // Starter is live now — not a future scheduled successor.
        scheduledPlanKey: null,
        effectiveAt: new Date().toISOString(),
      };
    } catch (err) {
      if (isKonnectScheduledChangeForbidden(err)) {
        throw new AppUserSubscriptionCancelError(
          "cancel_failed",
          "A scheduled plan change is blocking cancellation. Try again or contact support.",
        );
      }
      console.error("App-user immediate cancel (change to Starter) failed", err);
      throw new AppUserSubscriptionCancelError(
        "cancel_failed",
        "Could not cancel subscription",
      );
    }
  }

  let canceled;
  try {
    canceled = await cancelKonnectSubscription({
      subscriptionId: input.livePaid.id,
      timing: "next_billing_cycle",
    });
  } catch (err) {
    if (isKonnectScheduledChangeForbidden(err)) {
      throw new AppUserSubscriptionCancelError(
        "cancel_failed",
        "A scheduled plan change is blocking cancellation. Try again or contact support.",
      );
    }
    console.error("App-user subscription cancel failed", err);
    throw new AppUserSubscriptionCancelError(
      "cancel_failed",
      "Could not schedule subscription cancellation",
    );
  }

  const subscriptionId = canceled.id?.trim() || input.livePaid.id;

  // Same authoritative window the GET reports, so the two can never disagree.
  // The billing-anchor estimate stays as the last resort only.
  const effectiveAt =
    input.livePaid.activeTo ||
    (await readKonnectSubscriptionActiveWindow({ subscriptionId })).activeTo ||
    estimateNextBillingCycleIso(konnectSubscriptionBillingAnchorIso(canceled));

  return {
    subscriptionId,
    planId: input.localPlanId,
    planKey: input.livePaid.planKey,
    scheduledPlanKey: input.starterPlanKey,
    effectiveAt,
  };
}

/**
 * CAPE (cancel-at-period-end) already occupies the slot with no live paid row.
 * Immediate cancel must still end Paid now: restore (clears successors) then
 * `/change` onto Starter — `cancelWhenNoLivePaid` only reports alreadyScheduled.
 */
export async function immediateCancelOccupyingCapePaid(input: {
  canceledPaid: OpenMeterSubscriptionView;
  scheduledIds: string[];
  clientId: string;
  starterPlanKey: string;
  starterLocalPlanId: string;
  starterOpenMeterPlanId: string | null;
  customerId: string;
}): Promise<AppUserSubscriptionCancelResult> {
  await clearScheduledBeforeMutation({
    scheduledIds: input.scheduledIds,
    canceledPaidId: input.canceledPaid.id,
  });
  // Restore reactivates the same subscription id; /change does not need a
  // re-list for the id/planKey we already have.
  const livePaid: OpenMeterSubscriptionView = {
    ...input.canceledPaid,
    status: "active",
  };
  const localPlanId = await resolveLocalPlanIdFromOpenMeterSubscription(
    input.clientId,
    livePaid,
  );
  return scheduleLivePaidCancel({
    livePaid,
    localPlanId,
    starterPlanKey: input.starterPlanKey,
    starterLocalPlanId: input.starterLocalPlanId,
    starterOpenMeterPlanId: input.starterOpenMeterPlanId,
    timing: "immediate",
    customerId: input.customerId,
  });
}

/**
 * No live paid row: honor immediate cancel against a CAPE-occupied slot, else
 * the already-starter / already-scheduled / nothing-to-cancel exits.
 */
async function cancelAbsentLivePaid(input: {
  timing: SubscriptionChangeTiming;
  canceledPaid: OpenMeterSubscriptionView | undefined;
  liveStarter: OpenMeterSubscriptionView | undefined;
  scheduledIds: string[];
  clientId: string;
  starterPlanKey: string;
  starterLocalPlanId: string;
  starterOpenMeterPlanId: string | null;
  customerId: string;
}): Promise<AppUserSubscriptionCancelResult> {
  // CAPE-only: end-of-cycle cancel already ran; honor timing=immediate.
  if (
    input.timing === "immediate" &&
    input.canceledPaid?.id &&
    !input.liveStarter
  ) {
    try {
      return await immediateCancelOccupyingCapePaid({
        canceledPaid: input.canceledPaid,
        scheduledIds: input.scheduledIds,
        clientId: input.clientId,
        starterPlanKey: input.starterPlanKey,
        starterLocalPlanId: input.starterLocalPlanId,
        starterOpenMeterPlanId: input.starterOpenMeterPlanId,
        customerId: input.customerId,
      });
    } catch (err) {
      if (err instanceof AppUserSubscriptionCancelError) throw err;
      console.error("App-user immediate cancel from CAPE failed", err);
      throw new AppUserSubscriptionCancelError(
        "cancel_failed",
        "Could not cancel subscription immediately",
      );
    }
  }
  return cancelWhenNoLivePaid({
    clientId: input.clientId,
    liveStarter: input.liveStarter,
    canceledPaid: input.canceledPaid,
    starterLocalPlanId: input.starterLocalPlanId,
    starterPlanKey: input.starterPlanKey,
  });
}

/**
 * Cancel the app user's paid (non-Starter) plan.
 * Default: end of cycle (`next_billing_cycle`). Pass `timing: "immediate"` to
 * switch onto Starter now via Konnect `/change`. End-of-cycle cancel provisions
 * Starter lazily when Paid ends.
 */
export async function cancelAppUserSubscription(input: {
  clientId: string;
  externalUserId: string;
  confirm?: boolean;
  timing?: SubscriptionChangeTiming;
}): Promise<AppUserSubscriptionCancelResult> {
  const timing = input.timing ?? "next_billing_cycle";
  assertConfirm(
    input.confirm,
    timing === "immediate"
      ? "Confirm to cancel this subscription immediately"
      : "Confirm to cancel at the end of this billing cycle",
    AppUserSubscriptionCancelError,
    "confirm_required",
  );

  const clientId = input.clientId.trim();
  const externalUserId = input.externalUserId.trim();
  if (!clientId || !externalUserId) {
    throw new AppUserSubscriptionCancelError(
      "cancel_failed",
      "clientId and externalUserId are required",
    );
  }

  try {
    rejectOwnerWireRetailSubject(externalUserId);
  } catch (err) {
    mapOwnerWalletMutationError(err, AppUserSubscriptionCancelError);
  }

  if (!isHostedAdminClientAvailable()) {
    throw new AppUserSubscriptionCancelError(
      "openmeter_unavailable",
      "OpenMeter is not configured",
    );
  }

  try {
    await assertAppUserRetailBillingSubject({ clientId, externalUserId });
  } catch (err) {
    mapOwnerWalletMutationError(err, AppUserSubscriptionCancelError);
  }

  const client = getHostedAdminClient();
  const customer = await ensureOpenMeterCustomerForAppUser({
    client,
    clientId,
    externalUserId,
  });
  const { starterPlanKey, starterOpenMeterPlanId, starterLocalPlanId } =
    await loadStarterKeys(clientId);

  const listed = await listOpenMeterSubscriptionsForCustomer(client, customer.id);
  let { livePaid, scheduledPaid, canceledPaid, liveStarter, scheduledIds } =
    pickAppUserCancelTargets(listed, starterPlanKey, starterOpenMeterPlanId);

  if (!livePaid && scheduledPaid) {
    return cancelScheduledOnlyPaid({ clientId, scheduledPaid });
  }

  // Scheduled successors block cancel on a live paid plan. Clear them first.
  if (livePaid && scheduledIds.length > 0) {
    await clearScheduledBeforeMutation({
      scheduledIds,
      canceledPaidId: null,
    });
    const refreshed = await listOpenMeterSubscriptionsForCustomer(
      client,
      customer.id,
    );
    ({ livePaid, canceledPaid, liveStarter } = pickAppUserCancelTargets(
      refreshed,
      starterPlanKey,
      starterOpenMeterPlanId,
    ));
  }

  if (!livePaid) {
    return cancelAbsentLivePaid({
      timing,
      canceledPaid,
      liveStarter,
      scheduledIds,
      clientId,
      starterPlanKey,
      starterLocalPlanId,
      starterOpenMeterPlanId,
      customerId: customer.id,
    });
  }

  const localPlanId = await assertLivePaidCancelable({
    clientId,
    livePaid,
    starterPlanKey,
    starterOpenMeterPlanId,
  });
  return scheduleLivePaidCancel({
    livePaid,
    localPlanId,
    starterPlanKey,
    starterLocalPlanId,
    starterOpenMeterPlanId,
    timing,
    customerId: customer.id,
  });
}

export function appUserSubscriptionCancelHttpStatus(
  code: AppUserSubscriptionCancelErrorCode,
): number {
  switch (code) {
    case "openmeter_unavailable":
      return 503;
    case "no_subscription":
    case "already_starter":
      return 404;
    case "confirm_required":
    case "already_scheduled":
    case "owner_wallet_not_app_user":
      return 400;
    default:
      return 502;
  }
}

/**
 * Undo a pending end-of-cycle cancel given an already-listed subscription set.
 * Exported so tests can cover restore vs unschedule without OpenMeter customer
 * ensure / starter-plan DB setup.
 */
export async function resumeAppUserSubscriptionFromList(input: {
  clientId: string;
  listed: OpenMeterSubscriptionView[];
  starterPlanKey: string;
  starterOpenMeterPlanId: string | null;
}): Promise<AppUserSubscriptionResumeResult> {
  const resume = resolveAppUserResumeTarget(
    input.listed,
    input.starterPlanKey,
    input.starterOpenMeterPlanId,
  );
  if (!resume) {
    throw new AppUserSubscriptionResumeError(
      "nothing_to_resume",
      "No scheduled cancellation to undo",
    );
  }
  const { target, scheduledStarter, livePaid } = resume;
  const scheduledIds = listScheduledSubscriptionIds(input.listed);

  // planId is display context only — a DB lookup failure must never abort a
  // resume that already succeeded on the Konnect side.
  const safeResolvePlanId = async () => {
    try {
      return await resolveLocalPlanIdFromOpenMeterSubscription(input.clientId, target);
    } catch {
      return null;
    }
  };

  try {
    // Any scheduled successor (Starter or paid from a prior /change) makes
    // unschedule-cancelation 409 with only_single_subscription_allowed. Restore
    // clears successors — same as owner resume when scheduledStarterId is set.
    // Also restore when CAPE + scheduled Starter even if livePaid is absent
    // (canceled rows are not "live").
    const mustRestore =
      scheduledIds.length > 0 ||
      Boolean(scheduledStarter?.id && livePaid?.id === target.id);

    if (mustRestore) {
      const restored = await restoreKonnectSubscription({
        subscriptionId: target.id,
      });
      const planId = await safeResolvePlanId();
      return {
        resumed: true,
        subscriptionId: restored.id?.trim() || target.id,
        planId,
        planKey: target.planKey,
      };
    }

    try {
      const resumed = await unscheduleKonnectSubscriptionCancelation({
        subscriptionId: target.id,
      });
      const planId = await safeResolvePlanId();
      return {
        resumed: true,
        subscriptionId: resumed.id?.trim() || target.id,
        planId,
        planKey: target.planKey,
      };
    } catch (unscheduleErr) {
      // Successor race or Konnect-only conflict — restore clears successors.
      console.warn(
        "App-user subscription resume: unschedule failed, trying restore",
        target.id,
        unscheduleErr instanceof Error
          ? unscheduleErr.message
          : unscheduleErr,
      );
      const restored = await restoreKonnectSubscription({
        subscriptionId: target.id,
      });
      const planId = await safeResolvePlanId();
      return {
        resumed: true,
        subscriptionId: restored.id?.trim() || target.id,
        planId,
        planKey: target.planKey,
      };
    }
  } catch (err) {
    if (err instanceof AppUserSubscriptionResumeError) throw err;
    console.error("App-user subscription resume failed", err);
    throw new AppUserSubscriptionResumeError(
      "resume_failed",
      "Could not cancel the scheduled cancellation",
    );
  }
}

/**
 * Undo a pending end-of-cycle cancel (mirror owner resume).
 */
export async function resumeAppUserSubscription(input: {
  clientId: string;
  externalUserId: string;
  confirm?: boolean;
}): Promise<AppUserSubscriptionResumeResult> {
  assertConfirm(
    input.confirm,
    "Confirm to keep your plan and cancel the scheduled cancellation",
    AppUserSubscriptionResumeError,
    "confirm_required",
  );

  const clientId = input.clientId.trim();
  const externalUserId = input.externalUserId.trim();
  if (!clientId || !externalUserId) {
    throw new AppUserSubscriptionResumeError(
      "resume_failed",
      "clientId and externalUserId are required",
    );
  }

  try {
    rejectOwnerWireRetailSubject(externalUserId);
  } catch (err) {
    mapOwnerWalletMutationError(err, AppUserSubscriptionResumeError);
  }
  // Keeping a plan would charge another period on a rail the app has left.
  await assertOpenMeterBalanceApp(clientId, "its users' OpenMeter plans end at the move and cannot be kept");

  if (!isHostedAdminClientAvailable()) {
    throw new AppUserSubscriptionResumeError(
      "openmeter_unavailable",
      "OpenMeter is not configured",
    );
  }

  try {
    await assertAppUserRetailBillingSubject({ clientId, externalUserId });
  } catch (err) {
    mapOwnerWalletMutationError(err, AppUserSubscriptionResumeError);
  }

  const client = getHostedAdminClient();
  const customer = await ensureOpenMeterCustomerForAppUser({
    client,
    clientId,
    externalUserId,
  });
  const { starterPlanKey, starterOpenMeterPlanId } = await loadStarterKeys(clientId);
  const listed = await listOpenMeterSubscriptionsForCustomer(client, customer.id);

  return resumeAppUserSubscriptionFromList({
    clientId,
    listed,
    starterPlanKey,
    starterOpenMeterPlanId,
  });
}

export function appUserSubscriptionResumeHttpStatus(
  code: AppUserSubscriptionResumeErrorCode,
): number {
  switch (code) {
    case "openmeter_unavailable":
      return 503;
    case "nothing_to_resume":
      return 404;
    case "confirm_required":
    case "owner_wallet_not_app_user":
      return 400;
    default:
      return 502;
  }
}

/**
 * Derive pending end-of-cycle cancel for GET subscription responses, scoped to
 * the subscription the response reports so the two can never disagree.
 */
export async function resolveAppUserPendingCancel(input: {
  clientId: string;
  subscription: OpenMeterSubscriptionView;
}): Promise<AppUserPendingCancel | null> {
  if (!isOccupyingCanceledSubscription(input.subscription)) {
    return null;
  }

  const { starterPlanKey, starterOpenMeterPlanId, starterLocalPlanId } =
    await loadStarterKeys(input.clientId);

  const planId =
    (await resolveLocalPlanIdFromOpenMeterSubscription(
      input.clientId,
      input.subscription,
    )) ??
    (isAppUserStarterSubscription(
      input.subscription,
      starterPlanKey,
      starterOpenMeterPlanId,
    )
      ? starterLocalPlanId
      : null);

  let planName: string | null = null;
  if (planId) {
    const rows = await db
      .select({
        name: plans.name,
        isStarterDefault: plans.isStarterDefault,
        isNetworkDefault: plans.isNetworkDefault,
      })
      .from(plans)
      .where(eq(plans.id, planId))
      .limit(1);
    if (rows[0]) {
      planName = planDisplayNameWithStarter(rows[0]);
    }
  }

  return deriveAppUserPendingCancel({
    subscription: input.subscription,
    planId,
    planName,
  });
}
