"""network_lines: the default network, a custom one, and the refusal without EV limits.

Run by hand, from this directory (no workflow runs it): python3 -B -m unittest test_entrypoint.py
"""

import os
import unittest
from unittest import mock

import entrypoint

V2 = {
    "SIGNER_NETWORK": "lp2-testnet",
    "SIGNER_CHAIN_ID": "421614",
    "SIGNER_CONTROLLER_ADDRESS": "0x74671f36CA307674F7f02Da53a127Eb6408FfD62",
    "SIGNER_WEI_PER_USD": "1000000",
    "SIGNER_MAX_TICKET_EV": "5000000",
    "SIGNER_MAX_BATCH_EV": "50000000",
}


def lines(env: dict[str, str]) -> list[str]:
    with mock.patch.dict(os.environ, env, clear=True):
        return entrypoint.network_lines()


class NetworkLines(unittest.TestCase):
    def test_default_is_arbitrum_one_alone(self) -> None:
        self.assertEqual(lines({}), ['Network = "arbitrum-one-mainnet"'])

    def test_custom_network(self) -> None:
        self.assertEqual(
            lines(V2),
            [
                'Network = "lp2-testnet"',
                "ChainID = 421614",
                'Controller = "0x74671f36CA307674F7f02Da53a127Eb6408FfD62"',
                'WeiPerUSD = "1000000"',
            ],
        )

    def test_units_per_usd_need_both_ev_limits(self) -> None:
        for missing in ("SIGNER_MAX_TICKET_EV", "SIGNER_MAX_BATCH_EV"):
            env = {k: v for k, v in V2.items() if k != missing}
            with self.assertRaises(SystemExit) as refused:
                lines(env)
            self.assertIn(missing, str(refused.exception))

    def test_values_that_would_break_the_config_are_refused(self) -> None:
        for name, value in (
            ("SIGNER_NETWORK", 'x"\nListen = "'),
            ("SIGNER_CHAIN_ID", "0"),
            ("SIGNER_CONTROLLER_ADDRESS", "0x123"),
            ("SIGNER_WEI_PER_USD", "1e6"),
        ):
            with self.assertRaises(SystemExit):
                lines({**V2, name: value})


if __name__ == "__main__":
    unittest.main()
