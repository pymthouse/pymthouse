# Limiting ticket face value on the signer

The signer refuses to sign a ticket whose face value is above a limit. The limit can be set as a share of the signer's
TicketBroker deposit. A fixed limit in wei, and a list of allowed recipients, need code changes that are specified below.

## The setting: `SIGNER_DEPOSIT_MULTIPLIER`

```
largest face value = TicketBroker deposit / SIGNER_DEPOSIT_MULTIPLIER
```

Set it on the `signer` service (livepeer/node, `deploy/builder/signer`). The entrypoint writes it to the signer's
configuration as `DepositMultiplier`, which livepeer/node checks for every payment (`pm/payerpolicy.go:61` at
`eliteprox/node` `2848483102dfb28907dcefcde3138f2cb1d5bad3`).

- A whole number from 1 to 999999999 is accepted. Anything else stops the signer from starting.
- Unset, the entrypoint writes nothing, livepeer/node's default of 1 applies, and the log says so.

### Choosing the value

Divide the deposit you normally hold by the largest face value you want to allow. For a 1 ETH deposit and a 0.01 ETH limit
that is 100.

**Leave room for the face values orchestrators quote.** livepeer/node's example orchestrator configuration uses a face value of
0.0024 ETH (`docs/orchestrator.md:183-184`). An orchestrator lowers that only to the deposit divided by its own
`PayerDepositMultiplier`, which defaults to 1 and does not know about ours. If our limit is below what it quotes, the signer
refuses its payments with 400.

The limit moves with the deposit:

- Topping up raises it and spending lowers it. Review the number when the usual deposit changes.
- When the deposit runs low, ordinary tickets can exceed the limit and are refused until it is topped up.
- It bounds one ticket, not the sum of several.

## Change needed in livepeer/node for a fixed limit

livepeer/node has no such setting at the pinned commit. The change:

1. `pm/payerpolicy.go`: an optional maximum in the policy.

```diff
 type PayerPolicy struct {
 	MaxTicketEV, MaxBatchEV *big.Rat
 	DepositMultiplier       int64
+	// MaxFaceValue is the largest face value to accept, in wei. nil means no fixed limit.
+	MaxFaceValue *big.Int
 }

 func DefaultPayerPolicy() PayerPolicy {
-	return PayerPolicy{big.NewRat(3_000_000_000_000, 1), big.NewRat(20_000_000_000_000, 1), 1}
+	return PayerPolicy{MaxTicketEV: big.NewRat(3_000_000_000_000, 1), MaxBatchEV: big.NewRat(20_000_000_000_000, 1), DepositMultiplier: 1}
 }

 func (p PayerPolicy) Validate() error {
 	...
+	if p.MaxFaceValue != nil && p.MaxFaceValue.Sign() <= 0 {
+		return errors.New("maximum face value must be positive")
+	}
 	return nil
 }

 func (p PayerPolicy) Check(params TicketParams, count int, funds PayerFunds) error {
 	...
+	if p.MaxFaceValue != nil && params.FaceValue.Cmp(p.MaxFaceValue) > 0 {
+		return errors.New("ticket face value exceeds the configured maximum")
+	}
 	return nil
 }
```

2. `signer/app.go`: a `MaxFaceValue` setting (`--max-face-value`, wei, optional) in `Params`, copied in `payerPolicy()`.
3. Tests: a face value equal to the limit is accepted, one wei more is refused, and unset leaves behaviour unchanged.

Part 1 was compiled and tested on its own, with stand-ins for the types it uses from the rest of livepeer/node. Parts 2 and 3
have not been written, and the change has not been built into the signer.

Once `NODE_REF` contains it, add `SIGNER_MAX_FACE_VALUE` to the entrypoint. livepeer/node rejects configuration keys it does not
know (`docs/configuration.md:3`), so an older signer given this one stops instead of ignoring it.

## Change needed for a recipient allowlist

Neither the signer nor Batteries has one at the pinned commits.

- **For every payment, in livepeer/node:** an `AllowedRecipients` setting (addresses), checked in `generate`
  (`signer/service.go:432`) where the ticket recipient is read, before the webhook is asked. If the setting is present and
  empty or unreadable, refuse every payment.
- **For some funds only, in Batteries:** a list on the grant, checked in `internal/store/auth.go` `decide`. The signer already
  sends the ticket recipient as the session's orchestrator address, and Batteries knows which grant pays.

## Interim: the go-livepeer signer

`docker/signer-dmz` still runs go-livepeer and is being removed. Until then its entrypoints read the same variable and pass it as
`-depositMultiplier`, with the same rules. It is a separate deployment with its own variables. Nothing further will be added there.
