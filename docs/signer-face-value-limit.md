# Limiting ticket face value on the signer

The signer refuses to sign a ticket whose face value is above a limit. Today that limit can be set as a share of the
signer's TicketBroker deposit. A fixed limit in wei needs a change in go-livepeer, specified below.

## The setting: `SIGNER_DEPOSIT_MULTIPLIER`

```
largest face value = TicketBroker deposit / SIGNER_DEPOSIT_MULTIPLIER
```

Both signer entrypoints pass it to go-livepeer as `-depositMultiplier`, which applies in remote-signer mode
(go-livepeer 0.9.3, `pm/sender.go:224`). A whole number from 1 to 999999999 is accepted; anything else stops the signer
from starting. Unset, no flag is passed, go-livepeer's own default applies, and the entrypoint says so in its log.

To choose it, divide the deposit you normally hold by the largest face value you want to allow, and round up. For a
1 ETH deposit and a 0.01 ETH limit that is 100.

The limit moves with the deposit:

- Topping up raises it and spending lowers it. Review the number when the usual deposit changes.
- When the deposit runs low, ordinary tickets can exceed the limit and payments are refused until it is topped up.
- It bounds one ticket, not the sum of several.

There is no `SIGNER_MAX_FACE_VALUE`. go-livepeer has a `-maxFaceValue` flag, but reads it only with `-orchestrator`, for
tickets it receives. Passing it to the remote signer would have no effect.

## Change needed in go-livepeer for a fixed limit

Against `773734d91e068a6ad9f870d16af97a27abea6216` (v0.9.3). The two files are unchanged in v0.9.4. **This patch has not
been compiled or tested.**

1. `pm/sender.go`: the sender holds an optional maximum face value and checks it before the expected-value checks.

```diff
 type sender struct {
 	...
 	depositMultiplier int
+	// maxFaceValue is the largest ticket face value to sign, in wei. nil means no fixed limit.
+	maxFaceValue *big.Int

 	sessions sync.Map
 }

+// NewSenderWithMaxFaceValue creates a Sender that refuses tickets above a fixed face value.
+func NewSenderWithMaxFaceValue(signer Signer, timeManager TimeManager, senderManager SenderManager, maxEV *big.Rat, maxTotalEV *big.Rat, depositMultiplier int, maxFaceValue *big.Int) Sender {
+	s := NewSender(signer, timeManager, senderManager, maxEV, maxTotalEV, depositMultiplier).(*sender)
+	if maxFaceValue != nil && maxFaceValue.Sign() > 0 {
+		s.maxFaceValue = new(big.Int).Set(maxFaceValue)
+	}
+	return s
+}

 func (s *sender) validateTicketParams(ticketParams *TicketParams, numTickets int) error {
 	...
+	if s.maxFaceValue != nil && ticketParams.FaceValue.Cmp(s.maxFaceValue) > 0 {
+		return fmt.Errorf("ticket faceValue %v > configured max faceValue %v", ticketParams.FaceValue, s.maxFaceValue)
+	}
+
 	ev := ticketEV(ticketParams.FaceValue, ticketParams.WinProb)
```

2. `cmd/livepeer/starter/starter.go`, in the `BroadcasterNode || RemoteSignerNode` block (line 1139): read the existing
   flag. Its default, `0`, means no fixed limit.

```diff
+			maxFaceValue, ok := new(big.Int).SetString(*cfg.MaxFaceValue, 10)
+			if !ok || maxFaceValue.Sign() < 0 {
+				panic(fmt.Errorf("-maxFaceValue must be a non-negative integer, but %v provided", *cfg.MaxFaceValue))
+			}
 			...
-			n.Sender = pm.NewSender(n.Eth, timeWatcher, senderWatcher, maxEV, maxTotalEV, *cfg.DepositMultiplier)
+			n.Sender = pm.NewSenderWithMaxFaceValue(n.Eth, timeWatcher, senderWatcher, maxEV, maxTotalEV, *cfg.DepositMultiplier, maxFaceValue)
```

3. Tests in `pm/sender_test.go`: a face value equal to the limit is accepted, one wei more is refused, and `0` leaves
   behaviour unchanged.

Once an image with this change is pinned, add `SIGNER_MAX_FACE_VALUE` (wei) to the entrypoints, passed as `-maxFaceValue`.
Require the new image at the same time: 0.9.3 accepts the flag and ignores it.
