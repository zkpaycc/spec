"""Unit and concurrency tests for the Python 3 reference webhook receiver (WH-06)."""

from __future__ import annotations

import json
import pathlib
import threading
import unittest

from receiver import (
    InMemoryReceiverStore,
    OrderRecord,
    WebhookVerificationError,
    handle_webhook,
    verify_zkpay_webhook,
)

VECTORS_PATH = pathlib.Path(__file__).resolve().parents[2] / "conformance.json"


class PythonWebhookReceiverTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.doc = json.loads(VECTORS_PATH.read_text(encoding="utf-8"))

    def test_conformance_vectors(self) -> None:
        for case in self.doc["cases"]:
            with self.subTest(case=case["name"]):
                raw_body = case["rawBody"].encode("utf-8")
                expected = case["expect"]
                if expected["valid"]:
                    event, signer = verify_zkpay_webhook(
                        raw_body,
                        case["headers"],
                        case["signers"],
                        now_seconds=case["nowSeconds"],
                    )
                    self.assertEqual(signer, expected["signer"])
                    self.assertEqual(event["id"], case["headers"]["webhook-id"])
                else:
                    with self.assertRaises(WebhookVerificationError) as ctx:
                        verify_zkpay_webhook(
                            raw_body,
                            case["headers"],
                            case["signers"],
                            now_seconds=case["nowSeconds"],
                        )
                    self.assertEqual(ctx.exception.code, expected["code"])

    def test_domain_tamper_fails_every_valid_vector(self) -> None:
        valid_cases = [c for c in self.doc["cases"] if c["expect"]["valid"]]
        self.assertGreater(len(valid_cases), 0)
        for case in valid_cases:
            with self.assertRaises(WebhookVerificationError) as ctx:
                verify_zkpay_webhook(
                    case["rawBody"].encode("utf-8"),
                    case["headers"],
                    case["signers"],
                    now_seconds=case["nowSeconds"],
                    domain_name="zkpay-webhooj",
                )
            self.assertEqual(ctx.exception.code, "bad_signature")

    def test_ten_concurrent_deliveries_store_one_row_and_unknown_id_returns_400(self) -> None:
        valid = next(c for c in self.doc["cases"] if c["name"] == "valid-payment-confirmed")
        raw_body = valid["rawBody"].encode("utf-8")

        unknown_store = InMemoryReceiverStore()
        status = handle_webhook(
            raw_body,
            valid["headers"],
            unknown_store,
            valid["signers"],
            merchant_id="mer_test",
            now_seconds=valid["nowSeconds"],
        )
        self.assertEqual(status, 400)
        self.assertEqual(len(unknown_store.applied_deliveries), 0)
        self.assertEqual(len(unknown_store.processed_events), 0)

        store = InMemoryReceiverStore(
            orders_by_payment_id={
                valid["expectedPaymentId"]: OrderRecord(
                    order_id="ord_4411",
                    payment_id=valid["expectedPaymentId"],
                    network="eip155:8453",
                    asset="eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
                    amount="100000000",
                )
            }
        )
        statuses: list[int] = []
        barrier = threading.Barrier(10)

        def worker() -> None:
            barrier.wait()
            code = handle_webhook(
                raw_body,
                valid["headers"],
                store,
                valid["signers"],
                merchant_id="mer_test",
                now_seconds=valid["nowSeconds"],
            )
            statuses.append(code)

        threads = [threading.Thread(target=worker) for _ in range(10)]
        for t in threads:
            t.start()
        for t in threads:
            t.join()

        self.assertEqual(statuses, [204] * 10)
        self.assertEqual(len(store.applied_deliveries), 1)
        self.assertEqual(store.orders_by_payment_id[valid["expectedPaymentId"]].status, "paid")


if __name__ == "__main__":
    unittest.main()
