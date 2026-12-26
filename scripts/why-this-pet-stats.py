#!/usr/bin/env python3
"""Compute Why-this-pet wait rates from adopt_train.csv.

A listing waited more than 100 days when AdoptionSpeed == 4.
Percents in the UI are these rates rounded to the nearest whole number.

Usage:
  python3 scripts/why-this-pet-stats.py path/to/adopt_train.csv
"""

from __future__ import annotations

import csv
import sys
from pathlib import Path


def waited_over_100(row: dict[str, str]) -> bool:
    return int(float(row["AdoptionSpeed"])) == 4


def age_months(row: dict[str, str]) -> int:
    return int(float(row.get("Age") or 0))


def rate(rows: list[dict[str, str]]) -> tuple[int, int, float]:
    waited = sum(1 for row in rows if waited_over_100(row))
    total = len(rows)
    pct = (100.0 * waited / total) if total else 0.0
    return waited, total, pct


def report(label: str, rows: list[dict[str, str]]) -> None:
    waited, total, pct = rate(rows)
    print(f"{label:28} {waited:5}/{total:<5} {pct:6.2f}%  UI {round(pct)}%")


def main() -> int:
    if len(sys.argv) != 2:
        print("Usage: python3 scripts/why-this-pet-stats.py path/to/adopt_train.csv", file=sys.stderr)
        return 2
    path = Path(sys.argv[1])
    with path.open(newline="", encoding="utf-8") as handle:
        rows = list(csv.DictReader(handle))

    report("overall", rows)
    report("age 0-2 months", [row for row in rows if age_months(row) <= 2])
    report("age 3-23 months", [row for row in rows if 3 <= age_months(row) <= 23])
    report("age 24-59 months", [row for row in rows if 24 <= age_months(row) <= 59])
    report("age 60+ months", [row for row in rows if age_months(row) >= 60])
    report(
        "mixed-breed dogs",
        [row for row in rows if row.get("Type") == "1" and row.get("Breed1") == "307"],
    )
    report(
        "domestic short-hair cats",
        [row for row in rows if row.get("Type") == "2" and row.get("Breed1") == "266"],
    )
    report("fee > 0", [row for row in rows if int(float(row.get("Fee") or 0)) > 0])
    report(
        "description < 60 chars",
        [row for row in rows if len((row.get("Description") or "").strip()) < 60],
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
