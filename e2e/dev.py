"""Commands against a running dev stack (`python e2e/run.py --dev`). They act on the latest dev project
unless `--project` names another.

  status                         grant, allocations and prepaid receipts
  checkout [--actor ID] --usd N  a Stripe test-mode Checkout URL topping up ACTOR (the tenant backend's call)
  usage --actor ID --usd N       one simulated fee-bearing ticket debiting ACTOR
  invoice --usd N                create and pay one sandbox usage invoice through settlement (stripefake)
  reconcile                      PymtHouse's prepaid reconcile, as its cron calls it
  release RECEIPT                release a parked prepaid receipt (the operator script, applied)
  allot --actor ID               allot a new user on the tenant work engine and register its route
  down                           remove the dev project, its volumes and its run directory
"""
import argparse
import os
import subprocess
import sys

import devmode
import project


def table(rows, columns):
    if not rows:
        print("  (none)")
        return
    widths = [max(len(column), *(len(str(row[column])) for row in rows)) for column in columns]
    print("  " + "  ".join(column.ljust(width) for column, width in zip(columns, widths)))
    for row in rows:
        print("  " + "  ".join(str(row[column]).ljust(width) for column, width in zip(columns, widths)))


def status(stack, ctx, _args):
    state = stack.fixture("dev-status")
    grant = state["grant"]
    print(f"Grant {ctx['tenant']}: total ${grant['total']}, unallocated ${grant['unallocated']}\n")
    print("Allocations")
    table(state["actors"], ("actor", "allocation", "status", "granted", "spent", "available"))
    print("\nPrepaid receipts")
    table(state["receipts"], ("receipt", "purpose", "payer", "usd", "state", "attempts", "updated", "last_error"))


def checkout(stack, ctx, args):
    learned = stack.fixture("dev-checkout", user=args.actor, usd_amount=args.usd)
    ctx.merge(learned)
    print(learned["last_checkout"]["url"])


def usage(stack, ctx, args):
    ctx.merge(stack.fixture("dev-usage", actor=args.actor, usd_amount=args.usd))


def invoice(stack, ctx, args):
    stack.fixture("dev-invoice", usd_amount=args.usd)


def reconcile(stack, ctx, _args):
    stack.fixture("dev-reconcile")


def release(stack, ctx, args):
    stack.builder_script("clearinghouse-release-receipt.ts", "--receipt", args.receipt, "--operator",
                         "dev-operator", "--reason", args.reason, "--apply")


def allot(stack, ctx, args):
    print(f"{args.actor}: allocation {devmode.allot(stack, ctx, args.actor)}")


def down(stack, ctx, args):
    devmode.finish(stack, args.directory, keep=False)


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--project", help="a dev project name (default: the latest started)")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("status").set_defaults(handler=status)
    sub = commands.add_parser("checkout")
    sub.add_argument("--actor", default=devmode.DEMO_USER)
    sub.add_argument("--usd", default="20")
    sub.set_defaults(handler=checkout)
    sub = commands.add_parser("usage")
    sub.add_argument("--actor", default=devmode.DEMO_USER)
    sub.add_argument("--usd", required=True)
    sub.set_defaults(handler=usage)
    sub = commands.add_parser("invoice")
    sub.add_argument("--usd", required=True)
    sub.set_defaults(handler=invoice)
    commands.add_parser("reconcile").set_defaults(handler=reconcile)
    sub = commands.add_parser("release")
    sub.add_argument("receipt", help="sbx:<acct>:<pi>, as `status` lists it")
    sub.add_argument("--reason", default="released from dev mode")
    sub.set_defaults(handler=release)
    sub = commands.add_parser("allot")
    sub.add_argument("--actor", required=True)
    sub.set_defaults(handler=allot)
    commands.add_parser("down").set_defaults(handler=down)
    args = parser.parse_args()
    args.directory = devmode.current_directory(args.project)
    stack, ctx = project.attach(args.directory)
    args.handler(stack, ctx, args)


if __name__ == "__main__":
    os.umask(0o077)
    try:
        main()
    except (ValueError, RuntimeError, AssertionError, subprocess.CalledProcessError) as exc:
        sys.exit(str(exc))
