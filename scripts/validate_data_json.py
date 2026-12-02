#!/usr/bin/env python3
"""Validate fetched JSON artifacts before the commit job writes them into data/."""
import json
import os
import shutil
import sys

SCHEMAS = {
    "funds": {
        "required": ["funds.json"],
        "optional": ["fees_cache.json", "etf_history.json", "fund_history.json"],
    },
    "market": {
        "required": ["market.json"],
        "optional": [],
    },
}


def validate_file(name, path):
    if os.path.islink(path):
        raise ValueError(f"Symlink not allowed: {name}")
    if not os.path.isfile(path):
        raise ValueError(f"Not a regular file: {name}")
    size = os.path.getsize(path)
    if size <= 2 or size > 20 * 1024 * 1024:
        raise ValueError(f"Unexpected file size ({size} B) for {name}")
    with open(path, "r", encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data, dict):
        raise ValueError(f"{name} must be a JSON object")

    if name == "funds.json":
        if not isinstance(data.get("updated_at"), str) or not data["updated_at"].strip():
            raise ValueError("funds.json missing updated_at")
        for key in ("nasdaq", "sp500", "etfs"):
            if not isinstance(data.get(key), list):
                raise ValueError(f"funds.json missing list field: {key}")
    elif name == "market.json":
        if not isinstance(data.get("trade_date"), str) or not data["trade_date"].strip():
            raise ValueError("market.json missing trade_date")
        if not isinstance(data.get("summary"), dict):
            raise ValueError("market.json missing summary object")
        if not isinstance(data.get("sentiment"), dict):
            raise ValueError("market.json missing sentiment object")


def main():
    if len(sys.argv) != 4 or sys.argv[1] not in SCHEMAS:
        print("Usage: validate_data_json.py <funds|market> <staging_dir> <dest_data_dir>", file=sys.stderr)
        sys.exit(2)

    mode, staging_dir, dest_dir = sys.argv[1], sys.argv[2], sys.argv[3]
    schema = SCHEMAS[mode]
    allowed = set(schema["required"] + schema["optional"])

    if not os.path.isdir(staging_dir):
        raise ValueError(f"Staging directory not found: {staging_dir}")

    entries = os.listdir(staging_dir)
    for entry in entries:
        if entry not in allowed:
            raise ValueError(f"Unexpected file in artifact: {entry}")

    for req in schema["required"]:
        if req not in entries:
            raise ValueError(f"Missing required artifact file: {req}")

    validated = []
    for entry in sorted(entries):
        src = os.path.join(staging_dir, entry)
        validate_file(entry, src)
        validated.append(entry)

    os.makedirs(dest_dir, exist_ok=True)
    for entry in validated:
        shutil.copyfile(os.path.join(staging_dir, entry), os.path.join(dest_dir, entry))
        print(f"Validated and staged data/{entry}")


if __name__ == "__main__":
    main()
