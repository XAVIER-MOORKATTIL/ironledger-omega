from __future__ import annotations

import unittest
import time
from decimal import Decimal

from ironledger_worker.dsa.cycles import tarjan_scc, enumerate_cycles
from ironledger_worker.dsa.subset_sum import reconcile_split_settlement
from ironledger_worker.dsa.streaming import pre_screen_utr_duplicates, BloomFilter, CountMinSketch, HyperLogLog
from ironledger_worker.dsa.intervals import detect_interval_overlaps, EffectiveDateLookup
from ironledger_worker.dsa.fuzzy import match_bank_narration, levenshtein_distance
from ironledger_worker.dsa.merkle import MerkleTree, verify_merkle_proof

from ironledger_worker.analytics.simpson import analyze_simpsons_paradox
from ironledger_worker.analytics.robust_outliers import robust_outlier_detection
from ironledger_worker.analytics.settlement_lag import predict_settlement_lag
from ironledger_worker.analytics.waterfall import calculate_waterfall_bridge


class TestTrap5Trap6(unittest.TestCase):

    def test_tarjan_deep_graph(self):
        n = 5000
        graph = {str(i): [str(i + 1)] for i in range(n)}
        graph[str(n)] = ["0"]
        sccs = tarjan_scc(graph)
        self.assertTrue(len(sccs) > 0)

    def test_subset_sum_exact(self):
        invoices = [
            {"invoiceId": "inv-1", "amountMinor": 1000},
            {"invoiceId": "inv-2", "amountMinor": 2500},
            {"invoiceId": "inv-3", "amountMinor": 1500},
            {"invoiceId": "inv-4", "amountMinor": 4000},
        ]
        res = reconcile_split_settlement(4000, invoices, tolerance_minor=0)
        self.assertTrue(res["matched"])
        self.assertEqual(res["sumMinor"], "4000")

    def test_streaming_sketches(self):
        bf = BloomFilter()
        bf.add("UTR123")
        self.assertIn("UTR123", bf)

        cms = CountMinSketch()
        cms.add("vendor-a", 5)
        self.assertGreaterEqual(cms.estimate("vendor-a"), 5)

        hll = HyperLogLog()
        for i in range(500):
            hll.add(f"item-{i}")
        est = hll.estimate_cardinality()
        self.assertGreater(est, 100)

        pre = pre_screen_utr_duplicates(["UTR1", "UTR2", "UTR1"])
        self.assertEqual(pre["duplicateCount"], 1)

    def test_intervals_sweep_line(self):
        intervals = [
            {"id": "w1", "start": "2026-01-01", "end": "2026-01-10"},
            {"id": "w2", "start": "2026-01-05", "end": "2026-01-15"},
        ]
        overlaps = detect_interval_overlaps(intervals)
        self.assertGreater(len(overlaps), 0)

        lut = EffectiveDateLookup([("2026-01-01", 10), ("2026-06-01", 12)])
        self.assertEqual(lut.lookup("2026-03-01"), 10)
        self.assertEqual(lut.lookup("2026-07-01"), 12)

    def test_fuzzy_matching(self):
        dist = levenshtein_distance("ACME", "ACMY")
        self.assertEqual(dist, 1)
        matches = match_bank_narration("ACME Corp", ["ACME Corp", "Beta Inc"])
        self.assertGreater(len(matches), 0)

    def test_merkle_tree(self):
        items = ["tx1", "tx2", "tx3", "tx4"]
        tree = MerkleTree(items)
        root = tree.get_root()
        proof = tree.get_proof(0)
        self.assertTrue(verify_merkle_proof("tx1", proof, root))
        self.assertFalse(verify_merkle_proof("tx1-tampered", proof, root))

    def test_simpsons_paradox(self):
        period_a = [
            {"cohort": "Region North", "successes": 18, "total": 20},
            {"cohort": "Region South", "successes": 50, "total": 100},
        ]
        period_b = [
            {"cohort": "Region North", "successes": 85, "total": 100},
            {"cohort": "Region South", "successes": 9, "total": 20},
        ]
        res = analyze_simpsons_paradox(period_a, period_b)
        self.assertTrue(res["simpsonsParadoxWarning"])
        self.assertIn("rateEffect", res)
        self.assertIn("mixShiftEffect", res)
        # Verify decomposition reconciliation
        blended_diff = Decimal(res["blendedDiff"])
        rate_eff = Decimal(res["rateEffect"])
        mix_eff = Decimal(res["mixShiftEffect"])
        resid = Decimal(res["decompositionResidual"])
        self.assertAlmostEqual(float(blended_diff), float(rate_eff + mix_eff + resid), places=12)

    def test_robust_outliers(self):
        amounts = [1000, 1050, 1020, 1010, 1030, 500000]
        res = robust_outlier_detection(amounts)
        self.assertEqual(res["outlierCount"], 1)

    def test_settlement_lag_censored(self):
        invoices = [
            {"invoiceDate": "2026-01-01", "settledDate": "2026-01-02", "createdAt": "2026-01-01T00:00:00Z"},
            {"invoiceDate": "2026-01-01", "settledDate": None, "createdAt": "2026-01-01T00:00:00Z"},
        ]
        res = predict_settlement_lag(invoices, "2026-01-10T00:00:00Z")
        self.assertEqual(res["totalInvoices"], 2)
        self.assertEqual(res["censoredOpenCount"], 1)
        self.assertIsInstance(res["averageLagDays"], str)
        self.assertIn("kaplanMeierCurve", res)

        # Timezone offset / leakage test (createdAt > cutoff_ts)
        bad_invoices = [
            {"invoiceDate": "2026-01-01", "settledDate": None, "createdAt": "2026-01-15T00:00:00Z"}
        ]
        with self.assertRaises(ValueError):
            predict_settlement_lag(bad_invoices, "2026-01-10T00:00:00Z")

        # Empty / invalid timestamp tests
        from ironledger_worker.analytics.settlement_lag import datetime_from_iso
        with self.assertRaises(ValueError):
            datetime_from_iso("")
        with self.assertRaises(ValueError):
            datetime_from_iso(None)
        with self.assertRaises(ValueError):
            datetime_from_iso("not-a-date")


    def test_waterfall_bridge(self):
        buckets = {
            "volume": 20000,
            "channelMix": 5000,
            "feeRate": -1000,
            "taxTds": -2000,
            "timingUnreconciled": 3000,
        }
        res = calculate_waterfall_bridge(100000, 125000, buckets)
        self.assertEqual(res["residualMinor"], "0")
        self.assertTrue(res["ok"])

        with self.assertRaises(ValueError):
            calculate_waterfall_bridge(100000, 130000, buckets)

