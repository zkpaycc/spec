"""Zero-dependency Python 3 reference zkpay v2 webhook verifier and receiver (WH-06)."""

from __future__ import annotations

import json
import re
import threading
import time
from dataclasses import dataclass, field
from typing import Any

SECP256K1_P = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEFFFFFC2F
SECP256K1_N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141
SECP256K1_HALF_N = SECP256K1_N >> 1
SECP256K1_G = (
    0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798,
    0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8,
)

KECCAK_RC = (
    0x0000000000000001, 0x0000000000008082, 0x800000000000808A, 0x8000000080008000,
    0x000000000000808B, 0x0000000080000001, 0x8000000080008081, 0x8000000000008009,
    0x000000000000008A, 0x0000000000000088, 0x0000000080008009, 0x000000008000000A,
    0x000000008000808B, 0x800000000000008B, 0x8000000000008089, 0x8000000000008003,
    0x8000000000008002, 0x8000000000000080, 0x000000000000800A, 0x800000008000000A,
    0x8000000080008081, 0x8000000000008080, 0x0000000080000001, 0x8000000080008008,
)
KECCAK_ROTC = (
    1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 2, 14,
    27, 41, 56, 8, 25, 43, 62, 18, 39, 61, 20, 44,
)
KECCAK_PILN = (
    10, 7, 11, 17, 18, 3, 5, 16, 8, 21, 24, 4,
    15, 23, 19, 13, 12, 2, 20, 14, 22, 9, 6, 1,
)
MASK64 = (1 << 64) - 1

TIMESTAMP_RE = re.compile(r"^[0-9]{1,12}$")
SIG_HEX_RE = re.compile(r"^0x([0-9a-fA-F]{130})$")


def _rotl64(x: int, n: int) -> int:
    return ((x << n) | (x >> (64 - n))) & MASK64


def keccak256(data: bytes) -> bytes:
    rate = 136
    st = [0] * 25
    pad_len = rate - (len(data) % rate)
    padded = bytearray(data) + bytearray(pad_len)
    padded[len(data)] ^= 0x01
    padded[-1] ^= 0x80

    for off in range(0, len(padded), rate):
        for i in range(rate // 8):
            st[i] ^= int.from_bytes(padded[off + i * 8 : off + (i + 1) * 8], "little")
        for rnd in range(24):
            bc = [st[i] ^ st[i + 5] ^ st[i + 10] ^ st[i + 15] ^ st[i + 20] for i in range(5)]
            for i in range(5):
                t = bc[(i + 4) % 5] ^ _rotl64(bc[(i + 1) % 5], 1)
                for j in range(0, 25, 5):
                    st[j + i] ^= t
            t = st[1]
            for i in range(24):
                j = KECCAK_PILN[i]
                st[j], t = _rotl64(t, KECCAK_ROTC[i]), st[j]
            for j in range(0, 25, 5):
                row = st[j : j + 5]
                for i in range(5):
                    st[j + i] ^= (~row[(i + 1) % 5] & MASK64) & row[(i + 2) % 5]
            st[0] ^= KECCAK_RC[rnd]

    return b"".join(st[i].to_bytes(8, "little") for i in range(4))


def _point_add(p1: tuple[int, int] | None, p2: tuple[int, int] | None) -> tuple[int, int] | None:
    if p1 is None:
        return p2
    if p2 is None:
        return p1
    x1, y1 = p1
    x2, y2 = p2
    if x1 == x2:
        if (y1 + y2) % SECP256K1_P == 0:
            return None
        lam = (3 * x1 * x1 * pow(2 * y1, -1, SECP256K1_P)) % SECP256K1_P
    else:
        lam = ((y2 - y1) * pow(x2 - x1, -1, SECP256K1_P)) % SECP256K1_P
    x3 = (lam * lam - x1 - x2) % SECP256K1_P
    y3 = (lam * (x1 - x3) - y1) % SECP256K1_P
    return (x3, y3)


def _point_mul(k: int, p: tuple[int, int]) -> tuple[int, int] | None:
    res: tuple[int, int] | None = None
    addend: tuple[int, int] | None = p
    k %= SECP256K1_N
    while k > 0:
        if k & 1:
            res = _point_add(res, addend)
        addend = _point_add(addend, addend)
        k >>= 1
    return res


def _to_eip55(addr_bytes: bytes) -> str:
    lower = addr_bytes.hex()
    h = keccak256(lower.encode("ascii")).hex()
    return "0x" + "".join(c.upper() if int(h[i], 16) >= 8 else c for i, c in enumerate(lower))


def recover_eip712_signer(digest: bytes, sig_hex: str) -> str | None:
    m = SIG_HEX_RE.match(sig_hex)
    if m is None:
        return None
    raw = bytes.fromhex(m.group(1))
    r = int.from_bytes(raw[0:32], "big")
    s = int.from_bytes(raw[32:64], "big")
    v = raw[64]
    if v not in (27, 28) or r <= 0 or r >= SECP256K1_N or s <= 0 or s > SECP256K1_HALF_N:
        return None

    y_sq = (pow(r, 3, SECP256K1_P) + 7) % SECP256K1_P
    y = pow(y_sq, (SECP256K1_P + 1) // 4, SECP256K1_P)
    if pow(y, 2, SECP256K1_P) != y_sq:
        return None
    if (y & 1) != (v - 27):
        y = SECP256K1_P - y

    r_point = (r, y)
    z = int.from_bytes(digest, "big")
    r_inv = pow(r, -1, SECP256K1_N)
    u1 = (-z * r_inv) % SECP256K1_N
    u2 = (s * r_inv) % SECP256K1_N
    pub = _point_add(_point_mul(u1, SECP256K1_G), _point_mul(u2, r_point))
    if pub is None:
        return None
    pub_bytes = pub[0].to_bytes(32, "big") + pub[1].to_bytes(32, "big")
    return _to_eip55(keccak256(pub_bytes)[12:])


class WebhookVerificationError(Exception):
    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code


WEBHOOK_TYPEHASH = keccak256(b"Webhook(string id,uint64 timestamp,bytes32 bodyHash)")
DOMAIN_TYPEHASH = keccak256(b"EIP712Domain(string name,string version)")


def compute_webhook_digest(
    event_id: str,
    timestamp: int,
    raw_body: bytes,
    domain_name: str = "zkpay-webhook",
    domain_version: str = "1",
) -> bytes:
    domain_sep = keccak256(
        DOMAIN_TYPEHASH + keccak256(domain_name.encode("utf-8")) + keccak256(domain_version.encode("utf-8"))
    )
    body_hash = keccak256(raw_body)
    struct_hash = keccak256(
        WEBHOOK_TYPEHASH + keccak256(event_id.encode("utf-8")) + timestamp.to_bytes(32, "big") + body_hash
    )
    return keccak256(b"\x19\x01" + domain_sep + struct_hash)


def verify_zkpay_webhook(
    raw_body: bytes,
    headers: dict[str, str],
    trusted_signers: list[str],
    now_seconds: int | None = None,
    tolerance_seconds: int = 300,
    domain_name: str = "zkpay-webhook",
) -> tuple[dict[str, Any], str]:
    lowered = {k.lower(): v for k, v in headers.items()}
    event_id = lowered.get("webhook-id", "").strip()
    ts_raw = lowered.get("webhook-timestamp", "").strip()
    sig_header = lowered.get("webhook-signature", "").strip()
    if not event_id or not ts_raw or not sig_header or not TIMESTAMP_RE.match(ts_raw):
        raise WebhookVerificationError("missing_header", "Missing or malformed webhook headers")

    ts = int(ts_raw)
    now = int(time.time()) if now_seconds is None else now_seconds
    if abs(now - ts) > tolerance_seconds:
        raise WebhookVerificationError("stale_timestamp", "Timestamp outside allowed tolerance")

    digest = compute_webhook_digest(event_id, ts, raw_body, domain_name=domain_name)
    trusted = {addr.lower() for addr in trusted_signers}
    matched_signer: str | None = None
    for entry in sig_header.split():
        parts = entry.split(",")
        if len(parts) != 3 or parts[0] != "eip712v1":
            continue
        signer = recover_eip712_signer(digest, parts[2])
        if signer is not None and signer.lower() in trusted:
            matched_signer = signer
            break
    if matched_signer is None:
        raise WebhookVerificationError("bad_signature", "No valid eip712v1 signature from a pinned signer")

    try:
        event = json.loads(raw_body.decode("utf-8"))
    except Exception as exc:
        raise WebhookVerificationError("id_mismatch", "Body is not valid UTF-8 JSON") from exc

    if not isinstance(event, dict) or event.get("id") != event_id:
        raise WebhookVerificationError("id_mismatch", "Body id disagrees with webhook-id header")
    return event, matched_signer


@dataclass
class OrderRecord:
    order_id: str
    payment_id: str
    network: str
    asset: str
    amount: str
    status: str = "waiting"
    last_sequence: int = 0
    flagged_for_review: bool = False


@dataclass
class InMemoryReceiverStore:
    orders_by_payment_id: dict[str, OrderRecord] = field(default_factory=dict)
    processed_events: set[str] = field(default_factory=set)
    applied_deliveries: list[tuple[str, str, int]] = field(default_factory=list)
    _lock: threading.Lock = field(default_factory=threading.Lock)


def handle_webhook(
    raw_body: bytes,
    headers: dict[str, str],
    store: InMemoryReceiverStore,
    trusted_signers: list[str],
    merchant_id: str,
    now_seconds: int | None = None,
) -> int:
    try:
        event, _ = verify_zkpay_webhook(raw_body, headers, trusted_signers, now_seconds=now_seconds)
    except WebhookVerificationError:
        return 401

    event_type = str(event.get("type", ""))
    data = event.get("data", {})
    if not isinstance(data, dict):
        return 400

    if event_type == "webhook.ping" or event_type.startswith("destination."):
        return 204 if data.get("merchant_id") == merchant_id else 400

    if not event_type.startswith("payment.") or event_type == "payment.seen":
        return 204

    payment = data.get("payment")
    if not isinstance(payment, dict) or not isinstance(payment.get("id"), str):
        return 400

    with store._lock:
        order = store.orders_by_payment_id.get(payment["id"])
        if order is None:
            return 400
        if (
            payment.get("network") != order.network
            or payment.get("asset") != order.asset
            or payment.get("amount") != order.amount
        ):
            order.flagged_for_review = True
            return 204
        event_id = str(event["id"])
        if event_id in store.processed_events:
            return 204
        store.processed_events.add(event_id)
        seq = int(payment.get("sequence", 0))
        if seq >= order.last_sequence:
            order.last_sequence = seq
            order.status = str(payment.get("status", order.status))
            store.applied_deliveries.append((event_id, order.order_id, seq))
        return 204
