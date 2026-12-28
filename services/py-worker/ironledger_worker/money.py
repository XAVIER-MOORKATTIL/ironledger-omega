from __future__ import annotations

import datetime
import re
from decimal import Decimal, InvalidOperation, localcontext

MIN_BIGINT = -(2**63)
MAX_BIGINT = 2**63 - 1

ZERO_DEC = Decimal("0")
CURRENCY_RE = re.compile(r"^[A-Z]{3}$")
ISO_DATE_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
SLASH_YMD_RE = re.compile(r"^(\d{4})[/.](\d{1,2})[/.](\d{1,2})$")
INT_RE = re.compile(r"^[+-]?\d{1,19}$")
MAJOR_RE = re.compile(r"^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$")
FORMULA_PREFIXES = ("=", "+", "-", "@")

# ISO 4217 non-2 minor unit exponents
ZERO_DECIMAL_CURRENCIES = frozenset(
    {"JPY", "KRW", "VND", "CLP", "ISK", "UGX", "PYG", "RWF", "BIF", "DJF", "GNF", "KMF", "VUV", "XAF", "XOF", "XPF"}
)
THREE_DECIMAL_CURRENCIES = frozenset({"BHD", "IQD", "JOD", "KWD", "LYD", "OMR", "TND"})


class WorkerInputError(Exception):
    def __init__(self, code: str, detail: str = "") -> None:
        super().__init__(detail or code)
        self.code = code
        self.detail = detail or code


def currency_exponent(currency: str) -> int:
    code = currency.strip().upper()
    if not CURRENCY_RE.match(code):
        raise WorkerInputError("invalid_currency", f"Invalid ISO currency code: {code}")
    if code in ZERO_DECIMAL_CURRENCIES:
        return 0
    if code in THREE_DECIMAL_CURRENCIES:
        return 3
    return 2


def parse_currency(value: str, fallback: str | None = None) -> str:
    raw = value.strip().upper() if value else ""
    if not raw:
        if fallback:
            return parse_currency(fallback)
        raise WorkerInputError("missing_currency", "Currency is required")
    if not CURRENCY_RE.match(raw):
        raise WorkerInputError("invalid_currency", f"Invalid currency: {raw}")
    return raw


def parse_iso_date(value: str) -> str:
    raw = value.strip()
    if not raw:
        raise WorkerInputError("invalid_date", "Empty date")
    if "T" in raw and len(raw) >= 10:
        raw = raw[:10]
    m = ISO_DATE_RE.match(raw)
    if m:
        year, month, day = int(m.group(1)), int(m.group(2)), int(m.group(3))
    else:
        ms = SLASH_YMD_RE.match(raw)
        if not ms:
            raise WorkerInputError("invalid_date", f"Unsupported date format: {raw}")
        year, month, day = int(ms.group(1)), int(ms.group(2)), int(ms.group(3))
    try:
        dt = datetime.date(year, month, day)
    except ValueError as exc:
        raise WorkerInputError("invalid_date", f"Calendar date out of range: {raw}") from exc
    return dt.isoformat()


def parse_minor_int_str(value: str) -> int:
    raw = value.strip().replace(",", "")
    if not INT_RE.match(raw):
        raise WorkerInputError("invalid_minor_amount", f"Expected exact integer minor units: {raw}")
    n = int(raw)
    if n < MIN_BIGINT or n > MAX_BIGINT:
        raise WorkerInputError("amount_out_of_range", f"Minor unit amount exceeds BIGINT range: {raw}")
    return n


def parse_major_to_minor_int(value: str, currency: str) -> int:
    raw = value.strip().replace(",", "")
    if not raw:
        raise WorkerInputError("invalid_amount", "Empty amount")
    if len(raw) > 64:
        raise WorkerInputError("amount_out_of_range", f"Amount string too long: {raw[:24]}")
    if not MAJOR_RE.match(raw):
        raise WorkerInputError("invalid_amount", f"Invalid decimal amount: {raw}")
    exp = currency_exponent(currency)
    if "." in raw:
        frac = raw.split(".", 1)[1].rstrip("0")
        if len(frac) > exp:
            raise WorkerInputError(
                "excess_decimal_precision",
                f"Amount {raw} exceeds {exp} decimal place(s) for {currency}",
            )
    try:
        with localcontext() as ctx:
            ctx.prec = 64
            dec = Decimal(raw)
            if not dec.is_finite():
                raise WorkerInputError("invalid_amount", "Non-finite amount rejected")
            scaled = dec * (Decimal(10) ** exp)
            if scaled != scaled.to_integral_value():
                raise WorkerInputError(
                    "excess_decimal_precision",
                    f"Amount {raw} exceeds {exp} decimal place(s) for {currency}",
                )
            exact_int = int(scaled)
    except InvalidOperation as exc:
        raise WorkerInputError("invalid_amount", f"Unparseable decimal amount: {raw}") from exc
    if exact_int < MIN_BIGINT or exact_int > MAX_BIGINT:
        raise WorkerInputError("amount_out_of_range", f"Amount exceeds BIGINT range: {raw}")
    return exact_int


def parse_amount_to_minor(value: str, currency: str, amount_mode: str = "auto") -> int:
    raw = value.strip().replace(",", "")
    if not raw:
        raise WorkerInputError("invalid_amount", "Empty amount")
    if amount_mode == "minor":
        return parse_minor_int_str(raw)
    if amount_mode == "major":
        return parse_major_to_minor_int(raw, currency)
    return parse_major_to_minor_int(raw, currency)


def format_minor_as_decimal(amount_minor: int, currency: str) -> str:
    exp = currency_exponent(currency)
    if exp == 0:
        return str(amount_minor)
    quant = Decimal(10) ** (-exp)
    val = (Decimal(amount_minor) / (Decimal(10) ** exp)).quantize(quant)
    return format(val, "f")


def neutralize_csv_text(value: str) -> tuple[str, bool]:
    if not value:
        return "", False
    if value[0] in ("\t", "\r"):
        return "'" + value, True
    stripped = value.lstrip(" ")
    if stripped and stripped[0] in FORMULA_PREFIXES:
        return "'" + value, True
    return value, False