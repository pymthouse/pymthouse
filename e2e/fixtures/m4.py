"""The fixture's own view of M4: the clearinghouse admin on the private listener, read directly (never
through the fault proxy) so balances stay observable while a stage cuts the bridges off from M4."""
from dataclasses import dataclass
from decimal import Decimal
from urllib.parse import quote

from common import bearer, request, usd

PRIVATE = "http://127.0.0.1:8081"
PUBLIC = "http://m4:8080"
TENANTS = PRIVATE + "/v1/clearinghouse/tenants"


@dataclass(frozen=True)
class Grant:
    total: Decimal
    unallocated: Decimal


@dataclass(frozen=True)
class Allocation:
    allocation_id: str
    status: str
    granted: Decimal
    spent: Decimal
    available: Decimal


class M4Admin:
    def __init__(self, admin_token, tenant_id=None):
        self.headers = bearer(admin_token)
        self.tenant_id = tenant_id

    def _tenant(self, path=""):
        return f"{TENANTS}/{quote(self.tenant_id, safe='')}{path}"

    def _actor(self, actor_id, path=""):
        return self._tenant(f"/actors/{quote(actor_id, safe='')}/allocation{path}")

    def list_tenants(self):
        return request(TENANTS, headers=self.headers)

    def onboard(self, name, amount, ref):
        tenant = request(TENANTS, {"name": name, "amount": {"amount": str(amount), "currency": "USD"},
                                   "operation_ref": ref}, self.headers)
        self.tenant_id = tenant["tenant_id"]
        return tenant

    def allot(self, actor_id, amount, ref, label="E2E user"):
        """Allot (or, after a revoke, allot again); answers the allocation and its key, shown once."""
        return request(self._actor(actor_id), {"amount": {"amount": str(amount), "currency": "USD"},
                                               "operation_ref": ref, "label": label}, self.headers)

    def revoke(self, actor_id):
        return request(self._actor(actor_id, "/revoke"), {}, self.headers)

    def top_up_grant(self, amount, ref):
        """The admin grant top-up exactly as the bridges send it (same body, same ref)."""
        return request(self._tenant("/grant/top-up"),
                       {"amount": {"amount": amount, "currency": "USD"}, "operation_ref": ref}, self.headers)

    def grant(self):
        answer = request(self._tenant("/grant"), headers=self.headers)
        if answer["tenant_id"] != self.tenant_id:
            raise AssertionError("M4 answered another tenant's grant")
        return Grant(usd(answer["total"]), usd(answer["unallocated"]))

    def allocation(self, actor_id):
        answer = request(self._actor(actor_id), headers=self.headers)
        allowance = answer.get("allowance") or {}
        def amount(key):
            return usd(allowance[key]) if allowance.get(key) else Decimal(0)
        return Allocation(answer["allocation_id"], answer["status"], amount("granted"), amount("spent"),
                          amount("available"))

    def usage(self):
        return request(self._tenant("/usage"), headers=self.headers)["items"]


def balances(ctx):
    """(grant total, unallocated, actor available, actor spent) for the context's tenant and actor."""
    m4 = M4Admin(ctx["admin"], ctx["tenant"])
    grant, allocation = m4.grant(), m4.allocation(ctx["actor"])
    if allocation.allocation_id != ctx["allocation"]:
        raise AssertionError("Wrong actor allocation")
    return grant.total, grant.unallocated, allocation.available, allocation.spent


class Ledger:
    """Snapshots of one tenant's grant and some of its actors, for asserting exactly what moved."""

    def __init__(self, m4, *actors):
        self.m4, self.actors = m4, actors

    def take(self):
        return {"grant": self.m4.grant(), **{actor: self.m4.allocation(actor) for actor in self.actors}}

    def expect(self, before, what, total=0, unallocated=0, available=None):
        """Assert the grant moved by (total, unallocated), each actor's available balance by `available`
        (0 when not named), and that no actor was moved to another allocation."""
        after, available = self.take(), available or {}
        wanted = {"grant": (before["grant"].total + Decimal(total),
                            before["grant"].unallocated + Decimal(unallocated))}
        observed = {"grant": (after["grant"].total, after["grant"].unallocated)}
        for actor in self.actors:
            wanted[actor] = (before[actor].allocation_id, before[actor].available + Decimal(available.get(actor, 0)))
            observed[actor] = (after[actor].allocation_id, after[actor].available)
        if observed != wanted:
            raise AssertionError(f"{what}: expected {wanted}, observed {observed}")
        return after
