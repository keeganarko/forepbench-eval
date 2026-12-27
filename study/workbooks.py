"""Read only the parts of the original SpreadsheetBench archive needed by each stage."""

import hashlib
import io
import json
import re
import sys
import tarfile
from datetime import date, time, timedelta
from pathlib import Path

from openpyxl import load_workbook
from openpyxl.utils.datetime import to_excel

ARCHIVE = "9cf7228b54f1edcdd4b372eb736774adf29cb4f804c9920229bac6c154833399"
ROOT = "all_data_912_v0.1/"
POSITION = re.compile(r"(?:(?:'[^']+'|[A-Z_][A-Z_0-9 ]*)!)?([A-Z]{1,3}[1-9]\d*)(?::\1)?")


def select(archive):
    names = {info.name for info in archive if info.isfile()}
    rows = json.load(archive.extractfile(ROOT + "dataset.json"))
    selected = {}
    for task in rows:
        pos = task["answer_position"].strip().replace("$", "")
        match = POSITION.fullmatch(pos.upper())
        if not (task["instruction_type"].startswith("Cell-") and match):
            continue
        key = str(task["id"])
        folder = ROOT + task["spreadsheet_path"].strip("/") + "/"
        paths = {
            (i, k): folder + f"{i}_{key}_{k}.xlsx" for i in (1, 2, 3) for k in ("input", "answer")
        }
        if all(p in names for p in paths.values()):
            sheet = pos.split("!")[0].strip("'") if "!" in pos else task.get("answer_sheet")
            selected[key] = (paths, sheet, match[1], task["instruction"])
    if len(selected) != 89:
        raise ValueError("Unexpected task pool")
    return selected


def scalar(cell, epoch):
    value = cell.value
    if isinstance(value, (date, time, timedelta)):
        return to_excel(value, epoch)
    if cell.data_type == "f":
        return getattr(value, "text", value)
    if isinstance(value, str) and value.startswith("="):
        return "'" + value
    return value


def matrices(book, preview):
    grids = {}
    for ws in book.worksheets:
        rows = []
        for i, row in enumerate(ws.iter_rows()):
            values = []
            for j, cell in enumerate(row):
                if cell.value is None:
                    continue
                if i >= 5000 or j >= 250:
                    if preview:
                        continue
                    return None
                values.extend([None] * (j - len(values)))
                values.append(scalar(cell, book.epoch))
            if values:
                rows.extend([[] for _ in range(i - len(rows))])
                rows.append(values)
        grids[ws.title] = rows
    return grids


def read_stage(archive, stage, ids):
    tasks = select(archive)
    wanted = {}
    records = {}
    for key, (paths, sheet, addr, prompt) in tasks.items():
        if stage == "holdout" and key not in ids:
            continue
        for (i, kind), path in paths.items():
            if (i == 1) != (stage != "holdout") or (stage == "view" and kind == "answer"):
                continue
            wanted[path] = (key, i, kind, sheet, addr)
            records[key, i] = dict(id=key, pair=i, addr=addr)
            if stage == "first" and key == "54675":
                # Use the exact criterion in the public prompt without reprinting a name.
                records[key, i]["term"] = re.search(r"name '([^']+)'", prompt)[1]
            if stage == "view":
                records[key, i]["instruction"] = prompt
    for info in archive.getmembers():
        if info.name not in wanted:
            continue
        key, i, kind, sheet, addr = wanted.pop(info.name)
        buf = archive.extractfile(info).read()
        rec = records[key, i]
        modes = [False] if kind == "input" else ([True, False] if stage == "first" else [True])
        for cached in modes:
            book = load_workbook(
                io.BytesIO(buf), read_only=True, data_only=cached, keep_links=False
            )
            try:
                title = sheet or book.sheetnames[0]
                if title not in book.sheetnames:
                    rec["issue"] = "missingSheet"
                elif kind == "input":
                    rec["sheet"] = title
                    rec["grid"] = matrices(book, stage == "view")
                    cell = book[title][addr]
                    if i == 1 and cell.data_type == "f":
                        rec["original"] = scalar(cell, book.epoch)
                elif cached:
                    cell = book[title][addr]
                    rec["answerSheet"] = title
                    if cell.data_type != "e" and cell.value is not None:
                        rec["saved"] = scalar(cell, book.epoch)
                else:
                    cell = book[title][addr]
                    if cell.data_type == "f":
                        rec["reference"] = scalar(cell, book.epoch)
            finally:
                book.close()
    if wanted:
        raise ValueError("Missing workbook")
    for item in records.values():
        print(json.dumps(item, allow_nan=False, separators=(",", ":")))


if __name__ == "__main__":
    stage, source, *ids = sys.argv[1:]
    if stage not in {"view", "first", "holdout"}:
        raise SystemExit("Use view, first or holdout")
    with Path(source).open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != ARCHIVE:
            raise SystemExit("Archive SHA-256 mismatch")
    with tarfile.open(source, "r:gz") as archive:
        read_stage(archive, stage, set(ids))
