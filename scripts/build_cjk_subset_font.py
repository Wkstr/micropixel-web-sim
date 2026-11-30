#!/usr/bin/env python3
# SPDX-License-Identifier: Apache-2.0
"""Build a lightweight static TrueType (.ttf) CJK subset font for D1001 Web Simulator.

Collects all codepoints used by MicroPixel's 5-locale SysUI i18n catalogs
(en, zh-CN, zh-TW, ja-JP, ko-KR) plus built-in guest app i18n catalogs and
subsets a TrueType glyf source (default: WenQuanYi Micro Hei, Apache-2.0).
Zero external Python dependencies (pure stdlib TrueType subsetter).
"""

from __future__ import annotations

import argparse
import glob
import json
import math
import os
import struct
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_MICROPIXEL_ROOT = Path(os.environ.get("MICROPIXEL_ROOT", str(REPO_ROOT.parent / "micropixel"))).expanduser()
DEFAULT_SOURCE = Path("/usr/share/fonts/truetype/wqy/wqy-microhei.ttc")
DEFAULT_OUTPUT = REPO_ROOT / "artifacts" / "fonts" / "sysui-cjk-subset.ttf"

# TrueType composite glyph flags
ARG_1_AND_2_ARE_WORDS = 0x0001
WE_HAVE_A_SCALE = 0x0008
MORE_COMPONENTS = 0x0020
WE_HAVE_AN_X_AND_Y_SCALE = 0x0040
WE_HAVE_A_TWO_BY_TWO = 0x0080


def collect_required_codepoints(mp_root: Path) -> set[int]:
    chars: set[str] = set(chr(c) for c in range(0x20, 0x7F))
    # Language display names & common UI symbols
    chars.update("简体中文繁體中文日本語한국어English·—–…“”‘’→←↑↓°℃％×÷©®™")

    # 1. Host SysUI 5-locale catalogs (321 strings × 5 locales)
    host_i18n = mp_root / "firmware" / "espressif" / "main" / "host" / "ui" / "i18n"
    for path in sorted(host_i18n.glob("*.json")):
        data = json.loads(path.read_text(encoding="utf-8"))
        strings = data.get("strings", data)
        if isinstance(strings, dict):
            for val in strings.values():
                if isinstance(val, str):
                    chars.update(val)

    # 2. Built-in guest app localizations & titles (so chinese-demo etc. also work out of the box)
    guest_apps = mp_root / "guest" / "apps"
    for app_json in sorted(guest_apps.glob("*/app.json")):
        data = json.loads(app_json.read_text(encoding="utf-8"))
        title = data.get("title")
        if isinstance(title, str):
            chars.update(title)
        elif isinstance(title, dict):
            for val in (title.get("values") or {}).values():
                if isinstance(val, str):
                    chars.update(val)
    for i18n_json in sorted(guest_apps.glob("*/i18n/*.json")):
        data = json.loads(i18n_json.read_text(encoding="utf-8"))
        strings = data.get("strings", data)
        if isinstance(strings, dict):
            for val in strings.values():
                if isinstance(val, str):
                    chars.update(val)

    # Keep BMP codepoints >= 0x20 (cmap format 4)
    return {ord(c) for c in chars if 0x20 <= ord(c) <= 0xFFFF}


def calc_checksum(data: bytes) -> int:
    pad = (-len(data)) & 3
    if pad:
        data = data + b"\x00" * pad
    total = 0
    for (word,) in struct.iter_unpack(">I", data):
        total = (total + word) & 0xFFFFFFFF
    return total


def parse_sfnt_tables(data: bytes, face_index: int = 0) -> dict[str, bytes]:
    if data[:4] == b"ttcf":
        num_fonts = struct.unpack_from(">I", data, 8)[0]
        if face_index >= num_fonts:
            raise ValueError(f"TTC face_index {face_index} out of range ({num_fonts})")
        base = struct.unpack_from(">I", data, 12 + face_index * 4)[0]
    else:
        base = 0
    sfnt_ver = struct.unpack_from(">I", data, base)[0]
    if sfnt_ver != 0x00010000:
        raise ValueError(f"Source font is not TrueType glyf (sfntVersion={hex(sfnt_ver)})")
    num_tables = struct.unpack_from(">H", data, base + 4)[0]
    tables: dict[str, bytes] = {}
    for i in range(num_tables):
        tag_b, _cksum, off, length = struct.unpack_from(">4sIII", data, base + 12 + i * 16)
        tag = tag_b.decode("latin1")
        tables[tag] = data[off : off + length]
    return tables


def parse_cmap(cmap_data: bytes) -> dict[int, int]:
    num_sub = struct.unpack_from(">H", cmap_data, 2)[0]
    best_fmt12: int | None = None
    best_fmt4: int | None = None
    for i in range(num_sub):
        pid, eid, sub_off = struct.unpack_from(">HHI", cmap_data, 4 + i * 8)
        fmt = struct.unpack_from(">H", cmap_data, sub_off)[0]
        if fmt == 12 and (pid == 3 and eid == 10 or pid == 0):
            best_fmt12 = sub_off
        elif fmt == 4 and (pid == 3 and eid == 1 or pid == 0):
            best_fmt4 = sub_off

    mapping: dict[int, int] = {}
    if best_fmt12 is not None:
        so = best_fmt12
        n_groups = struct.unpack_from(">I", cmap_data, so + 12)[0]
        for g in range(n_groups):
            start_cp, end_cp, start_gid = struct.unpack_from(">III", cmap_data, so + 16 + g * 12)
            for cp in range(start_cp, min(end_cp, 0xFFFF) + 1):
                mapping[cp] = start_gid + (cp - start_cp)
        return mapping

    if best_fmt4 is None:
        raise ValueError("No Unicode format 4 or format 12 cmap subtable found")

    so = best_fmt4
    seg_count = struct.unpack_from(">H", cmap_data, so + 6)[0] // 2
    end_off = so + 14
    start_off = end_off + seg_count * 2 + 2
    delta_off = start_off + seg_count * 2
    range_off = delta_off + seg_count * 2

    for i in range(seg_count):
        end_c = struct.unpack_from(">H", cmap_data, end_off + i * 2)[0]
        start_c = struct.unpack_from(">H", cmap_data, start_off + i * 2)[0]
        delta = struct.unpack_from(">h", cmap_data, delta_off + i * 2)[0]
        ro = struct.unpack_from(">H", cmap_data, range_off + i * 2)[0]
        if start_c == 0xFFFF and end_c == 0xFFFF:
            break
        for cp in range(start_c, end_c + 1):
            if ro == 0:
                gid = (cp + delta) & 0xFFFF
            else:
                gid_addr = range_off + i * 2 + ro + (cp - start_c) * 2
                gid = struct.unpack_from(">H", cmap_data, gid_addr)[0]
                if gid != 0:
                    gid = (gid + delta) & 0xFFFF
            if gid != 0:
                mapping[cp] = gid
    return mapping


def parse_loca(loca_data: bytes, num_glyphs: int, index_to_loc_format: int) -> list[int]:
    if index_to_loc_format == 0:
        return [v * 2 for v in struct.unpack_from(f">{num_glyphs + 1}H", loca_data, 0)]
    if index_to_loc_format == 1:
        return list(struct.unpack_from(f">{num_glyphs + 1}I", loca_data, 0))
    raise ValueError(f"Unsupported indexToLocFormat={index_to_loc_format}")


def iter_composite_component_offsets(glyph_bytes: bytes) -> list[tuple[int, int]]:
    """Return list of (byte_offset_of_glyphIndex, old_gid) for composite glyph components."""
    if len(glyph_bytes) < 10:
        return []
    num_contours = struct.unpack_from(">h", glyph_bytes, 0)[0]
    if num_contours >= 0:
        return []
    pos = 10
    components: list[tuple[int, int]] = []
    while pos + 4 <= len(glyph_bytes):
        flags, comp_gid = struct.unpack_from(">HH", glyph_bytes, pos)
        components.append((pos + 2, comp_gid))
        pos += 4
        pos += 4 if (flags & ARG_1_AND_2_ARE_WORDS) else 2
        if flags & WE_HAVE_A_SCALE:
            pos += 2
        elif flags & WE_HAVE_AN_X_AND_Y_SCALE:
            pos += 4
        elif flags & WE_HAVE_A_TWO_BY_TWO:
            pos += 8
        if not (flags & MORE_COMPONENTS):
            break
    return components


def build_cmap_format4(cp_to_new_gid: dict[int, int]) -> bytes:
    """Build a minimal cmap table with Unicode BMP format 4 subtable (platform 0/3 & 3/1)."""
    cps = sorted(cp for cp in cp_to_new_gid if 0 <= cp <= 0xFFFE)
    segments: list[tuple[int, int, int]] = []  # (start, end, delta)
    for cp in cps:
        gid = cp_to_new_gid[cp]
        delta = (gid - cp) & 0xFFFF
        if segments and segments[-1][1] + 1 == cp and segments[-1][2] == delta:
            s, _e, d = segments[-1]
            segments[-1] = (s, cp, d)
        else:
            segments.append((cp, cp, delta))
    segments.append((0xFFFF, 0xFFFF, 1))

    seg_count = len(segments)
    seg_count_x2 = seg_count * 2
    entry_selector = int(math.floor(math.log2(seg_count)))
    search_range = (1 << entry_selector) * 2
    range_shift = seg_count_x2 - search_range

    end_codes = b"".join(struct.pack(">H", s[1]) for s in segments)
    start_codes = b"".join(struct.pack(">H", s[0]) for s in segments)
    id_deltas = b"".join(struct.pack(">H", s[2]) for s in segments)
    id_range_offsets = b"\x00\x00" * seg_count

    subtable_body = end_codes + b"\x00\x00" + start_codes + id_deltas + id_range_offsets
    subtable_len = 14 + len(subtable_body)
    subtable = (
        struct.pack(">HHHHHHH", 4, subtable_len, 0, seg_count_x2, search_range, entry_selector, range_shift)
        + subtable_body
    )

    # Header: version=0, numTables=2; both (0,3) and (3,1) share the same subtable offset
    header_len = 4 + 2 * 8
    header = struct.pack(">HH", 0, 2)
    header += struct.pack(">HHI", 0, 3, header_len)
    header += struct.pack(">HHI", 3, 1, header_len)
    return header + subtable


def subset_ttf(source_path: Path, codepoints: set[int], face_index: int = 0) -> tuple[bytes, dict]:
    raw = source_path.read_bytes()
    tables = parse_sfnt_tables(raw, face_index=face_index)
    for req in ("head", "hhea", "maxp", "cmap", "hmtx", "loca", "glyf"):
        if req not in tables:
            raise ValueError(f"Missing required TrueType table: {req}")

    head = bytearray(tables["head"])
    hhea = bytearray(tables["hhea"])
    maxp = bytearray(tables["maxp"])
    hmtx = tables["hmtx"]
    loca = tables["loca"]
    glyf = tables["glyf"]

    old_num_glyphs = struct.unpack_from(">H", maxp, 4)[0]
    old_num_hmetrics = struct.unpack_from(">H", hhea, 34)[0]
    index_to_loc_format = struct.unpack_from(">h", head, 50)[0]
    loca_offsets = parse_loca(loca, old_num_glyphs, index_to_loc_format)
    old_cmap = parse_cmap(tables["cmap"])

    # Collect required GIDs (always include GID 0 .notdef)
    keep_gids: set[int] = {0}
    matched_cps: dict[int, int] = {}
    missing_cps: list[int] = []
    for cp in sorted(codepoints):
        gid = old_cmap.get(cp)
        if gid is not None and gid < old_num_glyphs:
            keep_gids.add(gid)
            matched_cps[cp] = gid
        else:
            missing_cps.append(cp)

    # Recursively pull composite glyph components
    queue = list(keep_gids)
    while queue:
        gid = queue.pop()
        g_start, g_end = loca_offsets[gid], loca_offsets[gid + 1]
        if g_end <= g_start:
            continue
        g_bytes = glyf[g_start:g_end]
        for _off, comp_gid in iter_composite_component_offsets(g_bytes):
            if comp_gid < old_num_glyphs and comp_gid not in keep_gids:
                keep_gids.add(comp_gid)
                queue.append(comp_gid)

    # Remap old GID -> new compact GID (preserving 0 -> 0)
    ordered_old_gids = [0] + sorted(g for g in keep_gids if g != 0)
    old_to_new = {old: new for new, old in enumerate(ordered_old_gids)}
    new_num_glyphs = len(ordered_old_gids)

    # Rebuild glyf and long-format loca (indexToLocFormat = 1)
    new_glyf = bytearray()
    new_loca_offsets: list[int] = []
    for old_gid in ordered_old_gids:
        new_loca_offsets.append(len(new_glyf))
        g_start, g_end = loca_offsets[old_gid], loca_offsets[old_gid + 1]
        if g_end <= g_start:
            continue
        g_bytes = bytearray(glyf[g_start:g_end])
        for comp_off, comp_old_gid in iter_composite_component_offsets(g_bytes):
            struct.pack_into(">H", g_bytes, comp_off, old_to_new[comp_old_gid])
        new_glyf.extend(g_bytes)
        pad = (-len(new_glyf)) & 3
        if pad:
            new_glyf.extend(b"\x00" * pad)
    new_loca_offsets.append(len(new_glyf))
    new_loca = struct.pack(f">{len(new_loca_offsets)}I", *new_loca_offsets)

    # Rebuild hmtx with full (advanceWidth, lsb) for every glyph
    last_adv = struct.unpack_from(">H", hmtx, (old_num_hmetrics - 1) * 4)[0]
    new_hmtx = bytearray()
    for old_gid in ordered_old_gids:
        if old_gid < old_num_hmetrics:
            adv, lsb = struct.unpack_from(">Hh", hmtx, old_gid * 4)
        else:
            adv = last_adv
            lsb_off = old_num_hmetrics * 4 + (old_gid - old_num_hmetrics) * 2
            lsb = struct.unpack_from(">h", hmtx, lsb_off)[0] if lsb_off + 2 <= len(hmtx) else 0
        new_hmtx.extend(struct.pack(">Hh", adv, lsb))

    # Update head, hhea, maxp, OS/2, post, cmap
    struct.pack_into(">I", head, 8, 0)  # zero checkSumAdjustment before computing whole-font checksum
    struct.pack_into(">h", head, 50, 1)  # indexToLocFormat = 1 (long 32-bit loca)
    struct.pack_into(">H", hhea, 34, new_num_glyphs)
    struct.pack_into(">H", maxp, 4, new_num_glyphs)

    cp_to_new_gid = {cp: old_to_new[old_gid] for cp, old_gid in matched_cps.items()}
    new_cmap = build_cmap_format4(cp_to_new_gid)

    # Minimal post v3.0 (32 bytes, no glyph names)
    if "post" in tables and len(tables["post"]) >= 32:
        new_post = bytearray(tables["post"][:32])
        struct.pack_into(">I", new_post, 0, 0x00030000)
    else:
        new_post = bytearray(struct.pack(">IhhIiiii", 0x00030000, 0, 0, 0, 0, 0, 0, 0))

    out_tables: dict[str, bytes] = {
        "cmap": new_cmap,
        "glyf": bytes(new_glyf),
        "head": bytes(head),
        "hhea": bytes(hhea),
        "hmtx": bytes(new_hmtx),
        "loca": new_loca,
        "maxp": bytes(maxp),
        "post": bytes(new_post),
    }
    if "OS/2" in tables:
        os2 = bytearray(tables["OS/2"])
        if len(os2) >= 68 and cp_to_new_gid:
            struct.pack_into(">H", os2, 64, min(cp_to_new_gid))
            struct.pack_into(">H", os2, 66, max(cp_to_new_gid))
        out_tables["OS/2"] = bytes(os2)
    if "name" in tables:
        out_tables["name"] = tables["name"]

    # Assemble SFNT binary with sorted table directory
    tags = sorted(out_tables.keys())
    num_tables = len(tags)
    entry_selector = int(math.floor(math.log2(num_tables)))
    search_range = (1 << entry_selector) * 16
    range_shift = num_tables * 16 - search_range

    offset = 12 + num_tables * 16
    directory = bytearray()
    body = bytearray()
    head_offset = 0
    for tag in tags:
        tdata = out_tables[tag]
        if tag == "head":
            head_offset = offset
        cksum = calc_checksum(tdata)
        directory.extend(struct.pack(">4sIII", tag.encode("latin1"), cksum, offset, len(tdata)))
        body.extend(tdata)
        pad = (-len(tdata)) & 3
        if pad:
            body.extend(b"\x00" * pad)
        offset += len(tdata) + pad

    sfnt = bytearray(struct.pack(">IHHHH", 0x00010000, num_tables, search_range, entry_selector, range_shift))
    sfnt.extend(directory)
    sfnt.extend(body)

    whole_cksum = calc_checksum(bytes(sfnt))
    adjustment = (0xB1B0AFBA - whole_cksum) & 0xFFFFFFFF
    struct.pack_into(">I", sfnt, head_offset + 8, adjustment)

    stats = {
        "source": str(source_path),
        "requested_codepoints": len(codepoints),
        "covered_codepoints": len(cp_to_new_gid),
        "missing_codepoints": missing_cps,
        "glyph_count": new_num_glyphs,
        "output_bytes": len(sfnt),
    }
    return bytes(sfnt), stats


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help="Source TrueType .ttf or .ttc font")
    parser.add_argument("--face-index", type=int, default=0, help="Face index when source is a .ttc collection")
    parser.add_argument("--micropixel-root", type=Path, default=DEFAULT_MICROPIXEL_ROOT)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT)
    args = parser.parse_args(argv)

    mp_root = args.micropixel_root.expanduser().resolve()
    if not args.source.is_file():
        print(f"Source font not found: {args.source}", file=sys.stderr)
        return 1

    codepoints = collect_required_codepoints(mp_root)
    ttf_bytes, stats = subset_ttf(args.source, codepoints, face_index=args.face_index)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_bytes(ttf_bytes)
    print(json.dumps({"output": str(args.output), **stats}, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
