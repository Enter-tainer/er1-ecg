"""从 `scripts/catalog/daily_tables.json` 生成 Worker 的列清单。

D1 的 daily 分两张表（100 列上限），Worker 需要知道哪些列属于 `daily`、
哪些属于 `daily_extra`，以及哪些是字符串列。手抄 109 列很容易漏，所以生成。

    python scripts/catalog/gen_daily_worker_columns.py

生成物：cf/worker/src/daily_columns.ts
"""
from __future__ import annotations

import io
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = ROOT / "scripts" / "catalog" / "daily_tables.json"
OUT = ROOT / "cf" / "worker" / "src" / "daily_columns.ts"

STRING_COLUMNS = {
    "primary_record_id",
    "records",
    "t0_local",
    "t_end_local",
    "day_ts",
    "formula_version",
}


def render(name: str, cols: list[str]) -> str:
    lines = [f"export const {name} = ["]
    lines += [f'  "{c}",' for c in cols]
    lines += ["] as const;", ""]
    return "\n".join(lines)


def main() -> int:
    spec = json.load(io.open(SPEC, encoding="utf-8"))
    daily = [c["name"] for c in spec["tables"]["daily"]]
    extra = [c["name"] for c in spec["tables"]["daily_extra"]]
    if not daily or not extra:
        raise SystemExit("[FAIL] daily_tables.json 缺表")
    out = "// 由 scripts/catalog/gen_daily_worker_columns.py 生成，请勿手改。\n\n"
    out += render("DAILY_COLUMNS", daily)
    out += render("EXTRA_COLUMNS", extra)
    out += "export const STRING_COLUMNS = new Set<string>([\n"
    out += "".join(f'  "{c}",\n' for c in sorted(STRING_COLUMNS))
    out += "]);\n\n"
    out += "export const ALL_COLUMNS = [...DAILY_COLUMNS, ...EXTRA_COLUMNS] as const;\n"
    OUT.write_text(out, encoding="utf-8")
    print(f"daily={len(daily)} extra={len(extra)} -> {OUT.relative_to(ROOT)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
