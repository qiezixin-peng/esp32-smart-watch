#!/usr/bin/env python3
"""
参数化 2 层 PCB Gerber + Excellon 钻孔 + SVG 原理/版图生成器（零第三方依赖）
用途：为毕业设计路线 1 的两块定制 2.54mm 排母转接底板自动布线并导出可直接上传嘉立创打样的 Gerber 压缩包。
"""

from __future__ import annotations

import heapq
import html
import json
import math
import zipfile
from dataclasses import dataclass
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
REPO_ROOT = ROOT_DIR.parent
OUT_DIR = ROOT_DIR / "output"
SVG_DIR = REPO_ROOT / "docs" / "thesis-assets"

GRID_MM = 0.40
PAD_DIA_MM = 1.80
PIN_DRILL_MM = 1.00
MASK_EXP_MM = 0.12
VIA_PAD_MM = 0.90
VIA_DRILL_MM = 0.45
TRACE_SIGNAL_MM = 0.45
TRACE_POWER_MM = 0.70
POWER_NETS = {"GND", "BUS_3V3", "BUS_5V", "VBAT_RAW"}


@dataclass
class Pad:
    ref: str
    pin_name: str
    net: str
    x: float
    y: float
    drill: float = PIN_DRILL_MM
    dia: float = PAD_DIA_MM


@dataclass
class TraceSeg:
    net: str
    layer: int  # 0=Top (GTL), 1=Bottom (GBL)
    x1: float
    y1: float
    x2: float
    y2: float
    width: float


@dataclass
class Via:
    net: str
    x: float
    y: float
    dia: float = VIA_PAD_MM
    drill: float = VIA_DRILL_MM


def snap(val_mm: float) -> int:
    return int(round(val_mm / GRID_MM))


def to_mm(grid_idx: int) -> float:
    return round(grid_idx * GRID_MM, 4)


def fmt_gerber(mm: float) -> str:
    return str(int(round(mm * 10000)))


def collect_pads(board: dict) -> tuple[list[Pad], list[tuple[float, float]]]:
    pads: list[Pad] = []
    for hdr in board["headers"]:
        x0 = float(hdr["x"])
        y0 = float(hdr["y"])
        dx = float(hdr.get("dx", 2.54))
        dy = float(hdr.get("dy", 0.0))
        for i, p in enumerate(hdr["pins"]):
            pads.append(
                Pad(
                    ref=hdr["ref"],
                    pin_name=p["name"],
                    net=p.get("net", ""),
                    x=round(x0 + i * dx, 3),
                    y=round(y0 + i * dy, 3),
                )
            )
    holes = [(float(h[0]), float(h[1])) for h in board.get("mount_holes", [])]
    return pads, holes


def route_two_layer(board: dict, pads: list[Pad], holes: list[tuple[float, float]]) -> tuple[list[TraceSeg], list[Via]]:
    w_mm = float(board["width_mm"])
    h_mm = float(board["height_mm"])
    cols = int(w_mm / GRID_MM) + 1
    rows = int(h_mm / GRID_MM) + 1

    # 构建每格净占用表（允许同网络走线穿过自己网络焊盘）
    pad_owner: dict[tuple[int, int], str] = {}
    blocked: set[tuple[int, int]] = set()

    for cx, cy in holes:
        gx, gy = snap(cx), snap(cy)
        for ix in range(max(0, gx - 5), min(cols, gx + 6)):
            for iy in range(max(0, gy - 5), min(rows, gy + 6)):
                if math.hypot(to_mm(ix) - cx, to_mm(iy) - cy) <= 2.1:
                    blocked.add((ix, iy))

    for ix in range(cols):
        for iy in range(rows):
            if ix <= 2 or ix >= cols - 3 or iy <= 2 or iy >= rows - 3:
                blocked.add((ix, iy))

    for p in pads:
        gx, gy = snap(p.x), snap(p.y)
        r_cells = 3
        owner_tag = p.net or f"__NC_{p.ref}_{p.pin_name}"
        for ix in range(max(0, gx - r_cells), min(cols, gx + r_cells + 1)):
            for iy in range(max(0, gy - r_cells), min(rows, gy + r_cells + 1)):
                if math.hypot(to_mm(ix) - p.x, to_mm(iy) - p.y) <= 1.25:
                    pad_owner[(ix, iy)] = owner_tag

    # 记录已占用的走线格子（per layer -> owner net）
    routed_cells: dict[tuple[int, int, int], str] = {}
    routed_vias: dict[tuple[int, int], str] = {}
    segments: list[TraceSeg] = []
    vias: list[Via] = []

    nets: dict[str, list[Pad]] = {}
    for p in pads:
        if p.net:
            nets.setdefault(p.net, []).append(p)

    # 先布短信号线，最后布长电源线，减少绕行冲突
    ordered_nets = sorted(
        nets.items(),
        key=lambda kv: (kv[0] in POWER_NETS, len(kv[1]), kv[0]),
    )

    dirs = [(1, 0), (-1, 0), (0, 1), (0, -1)]

    def cell_allowed(layer: int, ix: int, iy: int, net: str, via_check: bool = False) -> bool:
        if ix < 0 or ix >= cols or iy < 0 or iy >= rows:
            return False
        if (ix, iy) in blocked:
            return False
        p_own = pad_owner.get((ix, iy))
        if p_own is not None and p_own != net:
            return False
        for ox in range(-1, 2):
            for oy in range(-1, 2):
                nx, ny = ix + ox, iy + oy
                other_pad = pad_owner.get((nx, ny))
                if other_pad is not None and other_pad != net:
                    return False
                ro = routed_cells.get((layer, nx, ny))
                if ro is not None and ro != net:
                    return False
                vo = routed_vias.get((nx, ny))
                if vo is not None and vo != net:
                    return False
                if via_check:
                    ro_other = routed_cells.get((1 - layer, nx, ny))
                    if ro_other is not None and ro_other != net:
                        return False
        return True

    def astar_connect(start: tuple[int, int], target_set: set[tuple[int, int]], net: str) -> list[tuple[int, int, int]] | None:
        pq: list[tuple[int, int, int, int, int]] = []
        best: dict[tuple[int, int, int], int] = {}
        parent: dict[tuple[int, int, int], tuple[int, int, int] | None] = {}

        # 允许从起点所在双层焊盘任一层出发
        for l_init in (0, 1):
            node = (l_init, start[0], start[1])
            best[node] = 0
            parent[node] = None
            h0 = min(abs(start[0] - tx) + abs(start[1] - ty) for tx, ty in target_set)
            heapq.heappush(pq, (h0, 0, l_init, start[0], start[1]))

        while pq:
            _, cost, layer, ix, iy = heapq.heappop(pq)
            cur = (layer, ix, iy)
            if cost > best.get(cur, 10**9):
                continue
            if (ix, iy) in target_set and (ix, iy) != start:
                path = []
                p_cur: tuple[int, int, int] | None = cur
                while p_cur is not None:
                    path.append(p_cur)
                    p_cur = parent[p_cur]
                path.reverse()
                return path

            # 同层正交走线（Top 偏横向、Bottom 偏纵向以降低跨层阻塞）
            for dx, dy in dirs:
                nx, ny = ix + dx, iy + dy
                if not cell_allowed(layer, nx, ny, net, via_check=False):
                    continue
                step_cost = 10
                if (layer == 0 and dy != 0) or (layer == 1 and dx != 0):
                    step_cost = 16
                if routed_cells.get((layer, nx, ny)) == net:
                    step_cost = 1
                nc = cost + step_cost
                nxt = (layer, nx, ny)
                if nc < best.get(nxt, 10**9):
                    best[nxt] = nc
                    parent[nxt] = cur
                    h = min(abs(nx - tx) + abs(ny - ty) for tx, ty in target_set) * 10
                    heapq.heappush(pq, (nc + h, nc, layer, nx, ny))

            # 换层过孔（如果不在自己焊盘上，则需要满足双层过孔净空）
            other_layer = 1 - layer
            is_own_pad = pad_owner.get((ix, iy)) == net
            if is_own_pad or cell_allowed(other_layer, ix, iy, net, via_check=True):
                via_cost = 0 if is_own_pad else 24
                nxt = (other_layer, ix, iy)
                nc = cost + via_cost
                if nc < best.get(nxt, 10**9):
                    best[nxt] = nc
                    parent[nxt] = cur
                    h = min(abs(ix - tx) + abs(iy - ty) for tx, ty in target_set) * 10
                    heapq.heappush(pq, (nc + h, nc, other_layer, ix, iy))

        return None

    for net, net_pads in ordered_nets:
        if len(net_pads) < 2:
            continue
        width = TRACE_POWER_MM if net in POWER_NETS else TRACE_SIGNAL_MM
        connected_pads = [net_pads[0]]
        remaining = list(net_pads[1:])
        net_points: set[tuple[int, int]] = {(snap(net_pads[0].x), snap(net_pads[0].y))}

        while remaining:
            # 选距离已连通集合最近的下一个焊盘做 MST 式逐段布线
            best_idx = 0
            best_dist = 10**9
            for idx, cand in enumerate(remaining):
                cx, cy = snap(cand.x), snap(cand.y)
                d = min(abs(cx - px) + abs(cy - py) for px, py in net_points)
                if d < best_dist:
                    best_dist = d
                    best_idx = idx

            nxt_pad = remaining.pop(best_idx)
            start_pt = (snap(nxt_pad.x), snap(nxt_pad.y))
            path = astar_connect(start_pt, net_points, net)
            if path is None:
                raise RuntimeError(f"Auto-router failed for net {net} on board {board['id']} from {nxt_pad.ref}:{nxt_pad.pin_name}")

            # 压缩共线路径为线段并记录过孔
            exact_endpoints = {(snap(p.x), snap(p.y)): (p.x, p.y) for p in net_pads}
            seg_start = path[0]
            for k in range(1, len(path)):
                prev = path[k - 1]
                cur = path[k]
                net_points.add((cur[1], cur[2]))
                routed_cells[(cur[0], cur[1], cur[2])] = net
                routed_cells[(prev[0], prev[1], prev[2])] = net

                if cur[0] != prev[0]:
                    # 先输出前一段同层线段
                    if (prev[1], prev[2]) != (seg_start[1], seg_start[2]):
                        sx, sy = exact_endpoints.get((seg_start[1], seg_start[2]), (to_mm(seg_start[1]), to_mm(seg_start[2])))
                        ex, ey = exact_endpoints.get((prev[1], prev[2]), (to_mm(prev[1]), to_mm(prev[2])))
                        segments.append(TraceSeg(net, seg_start[0], sx, sy, ex, ey, width))
                    if pad_owner.get((cur[1], cur[2])) != net and (cur[1], cur[2]) not in routed_vias:
                        routed_vias[(cur[1], cur[2])] = net
                        vias.append(Via(net=net, x=to_mm(cur[1]), y=to_mm(cur[2])))
                    seg_start = cur
                else:
                    is_last = (k == len(path) - 1)
                    if not is_last:
                        nxt_node = path[k + 1]
                        dir1 = (cur[1] - seg_start[1], cur[2] - seg_start[2])
                        dir2 = (nxt_node[1] - cur[1], nxt_node[2] - cur[2])
                        collinear = nxt_node[0] == cur[0] and (dir1[0] * dir2[1] == dir1[1] * dir2[0])
                        if collinear:
                            continue
                    sx, sy = exact_endpoints.get((seg_start[1], seg_start[2]), (to_mm(seg_start[1]), to_mm(seg_start[2])))
                    ex, ey = exact_endpoints.get((cur[1], cur[2]), (to_mm(cur[1]), to_mm(cur[2])))
                    if (sx, sy) != (ex, ey):
                        segments.append(TraceSeg(net, cur[0], sx, sy, ex, ey, width))
                    seg_start = cur

            net_points.add(start_pt)
            connected_pads.append(nxt_pad)

    return segments, vias


def gerber_header(layer_desc: str, apertures: list[tuple[int, str]]) -> list[str]:
    lines = [
        f"G04 {layer_desc}*",
        "%FSLAX34Y34*%",
        "%MOMM*%",
        "%LPD*%",
    ]
    for dcode, spec in apertures:
        lines.append(f"%ADD{dcode}{spec}*%" if spec.startswith("C") else f"%ADD{dcode}{spec}*%")
    lines.append("G01*")
    return lines


def draw_silk_char(ch: str, ox: float, oy: float, scale: float = 0.28) -> list[tuple[float, float, float, float]]:
    # 简明 7 段矢量丝印字形（足够清晰标识芯片型号/引脚名）
    glyphs: dict[str, list[tuple[float, float, float, float]]] = {
        "0": [(0,0,2,0),(2,0,2,4),(2,4,0,4),(0,4,0,0)],
        "1": [(1,0,1,4)],
        "2": [(0,4,2,4),(2,4,2,2),(2,2,0,2),(0,2,0,0),(0,0,2,0)],
        "3": [(0,4,2,4),(2,4,2,0),(0,2,2,2),(0,0,2,0)],
        "4": [(0,4,0,2),(0,2,2,2),(2,4,2,0)],
        "5": [(2,4,0,4),(0,4,0,2),(0,2,2,2),(2,2,2,0),(2,0,0,0)],
        "6": [(2,4,0,4),(0,4,0,0),(0,0,2,0),(2,0,2,2),(2,2,0,2)],
        "7": [(0,4,2,4),(2,4,2,0)],
        "8": [(0,0,2,0),(2,0,2,4),(2,4,0,4),(0,4,0,0),(0,2,2,2)],
        "9": [(2,0,2,4),(2,4,0,4),(0,4,0,2),(0,2,2,2),(0,0,2,0)],
        "A": [(0,0,0,4),(0,4,2,4),(2,4,2,0),(0,2,2,2)],
        "B": [(0,0,0,4),(0,4,1.6,4),(1.6,4,2,3),(2,3,1.6,2),(0,2,1.8,2),(1.8,2,2,1),(2,1,1.6,0),(1.6,0,0,0)],
        "C": [(2,4,0,4),(0,4,0,0),(0,0,2,0)],
        "D": [(0,0,0,4),(0,4,1.5,4),(1.5,4,2,3),(2,3,2,1),(2,1,1.5,0),(1.5,0,0,0)],
        "E": [(2,4,0,4),(0,4,0,0),(0,0,2,0),(0,2,1.5,2)],
        "G": [(2,4,0,4),(0,4,0,0),(0,0,2,0),(2,0,2,2),(2,2,1,2)],
        "I": [(0.5,4,1.5,4),(1,4,1,0),(0.5,0,1.5,0)],
        "J": [(2,4,2,0),(2,0,0,0),(0,0,0,1.5)],
        "L": [(0,4,0,0),(0,0,2,0)],
        "M": [(0,0,0,4),(0,4,1,2),(1,2,2,4),(2,4,2,0)],
        "N": [(0,0,0,4),(0,4,2,0),(2,0,2,4)],
        "O": [(0,0,2,0),(2,0,2,4),(2,4,0,4),(0,4,0,0)],
        "P": [(0,0,0,4),(0,4,2,4),(2,4,2,2),(2,2,0,2)],
        "R": [(0,0,0,4),(0,4,2,4),(2,4,2,2),(2,2,0,2),(1,2,2,0)],
        "S": [(2,4,0,4),(0,4,0,2),(0,2,2,2),(2,2,2,0),(2,0,0,0)],
        "T": [(0,4,2,4),(1,4,1,0)],
        "U": [(0,4,0,0),(0,0,2,0),(2,0,2,4)],
        "V": [(0,4,1,0),(1,0,2,4)],
        "W": [(0,4,0.5,0),(0.5,0,1,2),(1,2,1.5,0),(1.5,0,2,4)],
        "-": [(0,2,2,2)],
        "_": [(0,0,2,0)],
        "+": [(0,2,2,2),(1,1,1,3)],
        ".": [(0.9,0,1.1,0.2)],
    }
    segs = glyphs.get(ch.upper(), [])
    return [(ox + a * scale, oy + b * scale, ox + c * scale, oy + d * scale) for (a, b, c, d) in segs]


def silk_text(text: str, x: float, y: float, scale: float = 0.28) -> list[tuple[float, float, float, float]]:
    out = []
    cx = x
    for ch in text:
        out.extend(draw_silk_char(ch, cx, y, scale))
        cx += 2.8 * scale
    return out


def generate_board_gerber(board: dict, pads: list[Pad], holes: list[tuple[float, float]], segs: list[TraceSeg], vias: list[Via]) -> Path:
    w_mm = float(board["width_mm"])
    h_mm = float(board["height_mm"])
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    zip_path = OUT_DIR / f"{board['id']}-gerber.zip"

    # Gerber Y 坐标向上，做 Y 镜像转换 (y_g = h_mm - y)
    gy = lambda y: h_mm - y

    apertures_copper = [
        (10, f"C,{PAD_DIA_MM:.3f}"),
        (11, f"C,{VIA_PAD_MM:.3f}"),
        (12, f"C,{TRACE_SIGNAL_MM:.3f}"),
        (13, f"C,{TRACE_POWER_MM:.3f}"),
    ]
    apertures_mask = [
        (10, f"C,{PAD_DIA_MM + 2 * MASK_EXP_MM:.3f}"),
    ]

    # TopLayer (GTL) & BottomLayer (GBL)
    top_lines = gerber_header(f"{board['id']} Top Copper", apertures_copper)
    bot_lines = gerber_header(f"{board['id']} Bottom Copper", apertures_copper)

    for lines, layer_idx in ((top_lines, 0), (bot_lines, 1)):
        lines.append("D10*")
        for p in pads:
            lines.append(f"X{fmt_gerber(p.x)}Y{fmt_gerber(gy(p.y))}D03*")
        lines.append("D11*")
        for v in vias:
            lines.append(f"X{fmt_gerber(v.x)}Y{fmt_gerber(gy(v.y))}D03*")
        for s in segs:
            if s.layer != layer_idx:
                continue
            dcode = "D13*" if s.width >= TRACE_POWER_MM - 0.01 else "D12*"
            lines.append(dcode)
            lines.append(f"X{fmt_gerber(s.x1)}Y{fmt_gerber(gy(s.y1))}D02*")
            lines.append(f"X{fmt_gerber(s.x2)}Y{fmt_gerber(gy(s.y2))}D01*")
        lines.append("M02*")

    # TopSolderMask (GTS) & BottomSolderMask (GBS)
    gts_lines = gerber_header(f"{board['id']} Top SolderMask", apertures_mask)
    gbs_lines = gerber_header(f"{board['id']} Bottom SolderMask", apertures_mask)
    for m_lines in (gts_lines, gbs_lines):
        m_lines.append("D10*")
        for p in pads:
            m_lines.append(f"X{fmt_gerber(p.x)}Y{fmt_gerber(gy(p.y))}D03*")
        m_lines.append("M02*")

    # TopSilkscreen (GTO): 外框标牌 + 排母参考号
    gto_lines = gerber_header(f"{board['id']} Top Silkscreen", [(10, "C,0.180")])
    gto_lines.append("D10*")
    for hdr in board["headers"]:
        x0 = float(hdr["x"])
        y0 = float(hdr["y"])
        for x1, y1, x2, y2 in silk_text(hdr["ref"], max(2.0, x0), max(1.0, y0 - 2.3), scale=0.26):
            gto_lines.append(f"X{fmt_gerber(x1)}Y{fmt_gerber(gy(y1))}D02*")
            gto_lines.append(f"X{fmt_gerber(x2)}Y{fmt_gerber(gy(y2))}D01*")
    for x1, y1, x2, y2 in silk_text("ESP32-V2", 3.5, h_mm - 2.6, scale=0.30):
        gto_lines.append(f"X{fmt_gerber(x1)}Y{fmt_gerber(gy(y1))}D02*")
        gto_lines.append(f"X{fmt_gerber(x2)}Y{fmt_gerber(gy(y2))}D01*")
    gto_lines.append("M02*")

    # BoardOutline (GKO)
    gko_lines = gerber_header(f"{board['id']} Board Outline", [(10, "C,0.150")])
    gko_lines.append("D10*")
    gko_lines.append(f"X{fmt_gerber(0)}Y{fmt_gerber(0)}D02*")
    gko_lines.append(f"X{fmt_gerber(w_mm)}Y{fmt_gerber(0)}D01*")
    gko_lines.append(f"X{fmt_gerber(w_mm)}Y{fmt_gerber(h_mm)}D01*")
    gko_lines.append(f"X{fmt_gerber(0)}Y{fmt_gerber(h_mm)}D01*")
    gko_lines.append(f"X{fmt_gerber(0)}Y{fmt_gerber(0)}D01*")
    gko_lines.append("M02*")

    # Excellon Drill (DRL)
    drl_lines = [
        "M48",
        "METRIC,TZ",
        f"T01C{PIN_DRILL_MM:.3f}",
        f"T02C{VIA_DRILL_MM:.3f}",
        "T03C2.200",
        "%",
        "G90",
        "G05",
        "T01",
    ]
    for p in pads:
        drl_lines.append(f"X{p.x:.3f}Y{gy(p.y):.3f}")
    if vias:
        drl_lines.append("T02")
        for v in vias:
            drl_lines.append(f"X{v.x:.3f}Y{gy(v.y):.3f}")
    if holes:
        drl_lines.append("T03")
        for hx, hy in holes:
            drl_lines.append(f"X{hx:.3f}Y{gy(hy):.3f}")
    drl_lines.append("M30")

    files = {
        "TopLayer.GTL": "\n".join(top_lines) + "\n",
        "BottomLayer.GBL": "\n".join(bot_lines) + "\n",
        "TopSolderMask.GTS": "\n".join(gts_lines) + "\n",
        "BottomSolderMask.GBS": "\n".join(gbs_lines) + "\n",
        "TopSilkscreen.GTO": "\n".join(gto_lines) + "\n",
        "BoardOutline.GKO": "\n".join(gko_lines) + "\n",
        "Drill_PTH.DRL": "\n".join(drl_lines) + "\n",
    }

    with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for fname, content in files.items():
            zf.writestr(fname, content)

    return zip_path


def generate_pcb_svg(board: dict, pads: list[Pad], holes: list[tuple[float, float]], segs: list[TraceSeg], vias: list[Via]) -> Path:
    SVG_DIR.mkdir(parents=True, exist_ok=True)
    scale = 12.0
    margin = 38.0
    w_mm = float(board["width_mm"])
    h_mm = float(board["height_mm"])
    svg_w = w_mm * scale + margin * 2
    svg_h = h_mm * scale + margin * 2 + 44

    sx = lambda x: margin + x * scale
    sy = lambda y: margin + 32 + y * scale

    parts = [
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{svg_w:.0f}" height="{svg_h:.0f}" viewBox="0 0 {svg_w:.0f} {svg_h:.0f}">',
        '<rect width="100%" height="100%" fill="#0f172a"/>',
        f'<text x="{margin}" y="24" fill="#38bdf8" font-size="16" font-weight="bold" font-family="Microsoft YaHei,sans-serif">{html.escape(board["title"])} ({w_mm:.0f}x{h_mm:.0f}mm)</text>',
        f'<text x="{margin}" y="42" fill="#94a3b8" font-size="11" font-family="Microsoft YaHei,sans-serif">{html.escape(board["subtitle"])}</text>',
        f'<rect x="{margin}" y="{margin + 32}" width="{w_mm * scale:.1f}" height="{h_mm * scale:.1f}" rx="8" fill="#064e3b" stroke="#fbbf24" stroke-width="2"/>',
    ]

    # Bottom traces (blue) then Top traces (red)
    for layer_idx, color in ((1, "#38bdf8"), (0, "#f43f5e")):
        for s in segs:
            if s.layer != layer_idx:
                continue
            parts.append(
                f'<line x1="{sx(s.x1):.2f}" y1="{sy(s.y1):.2f}" x2="{sx(s.x2):.2f}" y2="{sy(s.y2):.2f}" '
                f'stroke="{color}" stroke-width="{s.width * scale:.2f}" stroke-linecap="round" opacity="0.88"/>'
            )

    # Mounting holes
    for hx, hy in holes:
        parts.append(f'<circle cx="{sx(hx):.2f}" cy="{sy(hy):.2f}" r="{1.9 * scale:.2f}" fill="#f59e0b"/>')
        parts.append(f'<circle cx="{sx(hx):.2f}" cy="{sy(hy):.2f}" r="{1.1 * scale:.2f}" fill="#0f172a"/>')

    # Vias
    for v in vias:
        parts.append(f'<circle cx="{sx(v.x):.2f}" cy="{sy(v.y):.2f}" r="{0.5 * scale:.2f}" fill="#e2e8f0"/>')
        parts.append(f'<circle cx="{sx(v.x):.2f}" cy="{sy(v.y):.2f}" r="{0.22 * scale:.2f}" fill="#0f172a"/>')

    # Pads & pin names
    for p in pads:
        r_outer = (p.dia / 2) * scale
        r_drill = (p.drill / 2) * scale
        parts.append(f'<circle cx="{sx(p.x):.2f}" cy="{sy(p.y):.2f}" r="{r_outer:.2f}" fill="#fbbf24" stroke="#b45309" stroke-width="1"/>')
        parts.append(f'<circle cx="{sx(p.x):.2f}" cy="{sy(p.y):.2f}" r="{r_drill:.2f}" fill="#0f172a"/>')
        parts.append(f'<text x="{sx(p.x):.2f}" y="{sy(p.y) - r_outer - 3:.2f}" text-anchor="middle" fill="#f8fafc" font-size="8" font-family="sans-serif">{html.escape(p.pin_name)}</text>')

    # Header boxes / labels
    for hdr in board["headers"]:
        parts.append(
            f'<text x="{sx(float(hdr["x"])):.2f}" y="{sy(float(hdr["y"])) + 20:.2f}" fill="#fde68a" font-size="10" font-weight="bold" font-family="Microsoft YaHei,sans-serif">{html.escape(hdr["ref"])}: {html.escape(hdr["label"])}</text>'
        )

    ly = svg_h - 16
    parts.append(f'<text x="{margin}" y="{ly}" fill="#f43f5e" font-size="11" font-family="sans-serif">■ 顶层走线 (Top GTL)</text>')
    parts.append(f'<text x="{margin + 150}" y="{ly}" fill="#38bdf8" font-size="11" font-family="sans-serif">■ 底层走线 (Bottom GBL)</text>')
    parts.append(f'<text x="{margin + 315}" y="{ly}" fill="#fbbf24" font-size="11" font-family="sans-serif">● 2.54mm 大孔排母焊盘 (孔径 1.0mm)</text>')
    parts.append("</svg>")

    out_path = SVG_DIR / f"pcb-{board['id']}.svg"
    out_path.write_text("\n".join(parts), encoding="utf-8")
    return out_path


def generate_system_schematic_svg() -> Path:
    SVG_DIR.mkdir(parents=True, exist_ok=True)
    out_path = SVG_DIR / "hardware-schematic-overview.svg"
    svg = """<svg xmlns="http://www.w3.org/2000/svg" width="960" height="540" viewBox="0 0 960 540">
  <rect width="100%" height="100%" fill="#0b1120"/>
  <text x="28" y="34" fill="#38bdf8" font-size="20" font-weight="bold" font-family="Microsoft YaHei,sans-serif">基于 ESP32 的多端协同智能穿戴系统硬件拓扑与安全供电原理图 (v2.0 路线 1)</text>
  <text x="28" y="56" fill="#94a3b8" font-size="12" font-family="Microsoft YaHei,sans-serif">包含两块定制大孔转接底板 (Board 1 C3手环底板 + Board 2 桌面基站底板) 及成品主表 T-Watch V3 硬件连接明细</text>

  <!-- Node 1: C3 手环底板 -->
  <rect x="28" y="80" width="290" height="420" rx="14" fill="#111c33" stroke="#10b981" stroke-width="2"/>
  <text x="46" y="108" fill="#6ee7b7" font-size="15" font-weight="bold" font-family="Microsoft YaHei,sans-serif">端 1：ESP32-C3 无线手环 (Board 1)</text>
  <rect x="46" y="124" width="254" height="72" rx="8" fill="#1e293b" stroke="#f59e0b"/>
  <text x="58" y="148" fill="#fcd34d" font-size="12" font-weight="bold" font-family="sans-serif">TP4056 充放电保护 → 开关 → C3 5V</text>
  <text x="58" y="166" fill="#cbd5e1" font-size="11" font-family="sans-serif">3.7V锂电 ──▶ B+/B- ──▶ OUT+ ─[SW]─▶ 5V</text>
  <text x="58" y="184" fill="#fca5a5" font-size="11" font-family="sans-serif">安全红线：绝不直连 3V3 / 刷固件先关开关</text>

  <rect x="46" y="210" width="254" height="62" rx="8" fill="#1e293b" stroke="#38bdf8"/>
  <text x="58" y="234" fill="#7dd3fc" font-size="12" font-weight="bold" font-family="sans-serif">电量分压电路: VBAT ─ 100k ─ GPIO0 ─ 100k ─ GND</text>
  <text x="58" y="254" fill="#cbd5e1" font-size="11" font-family="sans-serif">analogReadMilliVolts * 2 → "bat" %</text>

  <rect x="46" y="286" width="254" height="196" rx="8" fill="#1e293b" stroke="#10b981"/>
  <text x="58" y="310" fill="#6ee7b7" font-size="13" font-weight="bold" font-family="sans-serif">ESP32-C3 SuperMini (80MHz 低功耗)</text>
  <text x="58" y="332" fill="#e2e8f0" font-size="12" font-family="sans-serif">I2C 总线: SDA = GPIO5 · SCL = GPIO6 (50kHz)</text>
  <text x="58" y="360" fill="#cbd5e1" font-size="12" font-family="sans-serif">├─ BME280 (0x76): 温度 / 湿度 / 气压</text>
  <text x="58" y="388" fill="#cbd5e1" font-size="12" font-family="sans-serif">├─ MAX30102 (0x57): 心率 / 血氧 (15s无佩戴降流)</text>
  <text x="58" y="416" fill="#cbd5e1" font-size="12" font-family="sans-serif">└─ LTR390 (0x53): UV 紫外线指数</text>
  <text x="58" y="456" fill="#38bdf8" font-size="11" font-family="sans-serif">BLE 5.0 GATT Server ("C3-Sensor") 每2秒推送JSON</text>

  <!-- BLE Link -->
  <line x1="318" y1="290" x2="365" y2="290" stroke="#38bdf8" stroke-width="3" stroke-dasharray="6,4"/>
  <text x="322" y="278" fill="#38bdf8" font-size="11" font-weight="bold" font-family="sans-serif">BLE</text>

  <!-- Node 2: T-Watch V3 主表 -->
  <rect x="365" y="80" width="265" height="420" rx="14" fill="#111c33" stroke="#6366f1" stroke-width="2"/>
  <text x="383" y="108" fill="#a5b4fc" font-size="15" font-weight="bold" font-family="Microsoft YaHei,sans-serif">端 2：T-Watch V3 主控手表</text>
  <rect x="383" y="128" width="229" height="352" rx="8" fill="#1e293b" stroke="#818cf8"/>
  <text x="395" y="154" fill="#e2e8f0" font-size="12" font-weight="bold" font-family="sans-serif">ESP32 双核 + 8MB PSRAM + 16MB Flash</text>
  <text x="395" y="182" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• Wire1 (GPIO21/22):</text>
  <text x="405" y="202" fill="#94a3b8" font-size="11" font-family="sans-serif">AXP202(0x35) + BMA423(±4g跌倒) + PCF8563(RTC)</text>
  <text x="395" y="232" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• MAX98357A I2S 功放扬声器:</text>
  <text x="405" y="252" fill="#94a3b8" font-size="11" font-family="sans-serif">BCK=GPIO26 · WS=GPIO25 · DOUT=GPIO33</text>
  <text x="395" y="282" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• SPM1423 PDM 数字麦克风:</text>
  <text x="405" y="302" fill="#94a3b8" font-size="11" font-family="sans-serif">CLK=GPIO0 · DATA=GPIO2 (16kHz→PSRAM)</text>
  <text x="395" y="332" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• 顶部红外遥控 LED: GPIO13 (38kHz NEC)</text>
  <text x="395" y="362" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• ST7789 240x240 屏 + FT6336 触控</text>
  <text x="395" y="392" fill="#cbd5e1" font-size="11.5" font-family="sans-serif">• LittleFS 断网队列 (/offline_q.jsonl)</text>
  <text x="395" y="422" fill="#38bdf8" font-size="11" font-family="sans-serif">• BLE双角色: 连C3手环 + 供微信小程序直连</text>
  <text x="395" y="452" fill="#6ee7b7" font-size="11" font-family="sans-serif">• WiFi MQTT(:1883) + AI HTTP(:3000)</text>

  <!-- WiFi/MQTT Link -->
  <line x1="630" y1="290" x2="675" y2="290" stroke="#f43f5e" stroke-width="3" stroke-dasharray="6,4"/>
  <text x="633" y="278" fill="#fda4af" font-size="11" font-weight="bold" font-family="sans-serif">MQTT</text>

  <!-- Node 3: ESP32 桌面基站底板 -->
  <rect x="675" y="80" width="257" height="420" rx="14" fill="#111c33" stroke="#f43f5e" stroke-width="2"/>
  <text x="693" y="108" fill="#fda4af" font-size="15" font-weight="bold" font-family="Microsoft YaHei,sans-serif">端 3：桌面接警基站 (Board 2)</text>
  <rect x="693" y="128" width="221" height="352" rx="8" fill="#1e293b" stroke="#fb7185"/>
  <text x="705" y="154" fill="#e2e8f0" font-size="12" font-weight="bold" font-family="sans-serif">ESP32-DevKit (WiFi MQTT 客户端)</text>
  <text x="705" y="186" fill="#cbd5e1" font-size="12" font-family="sans-serif">├─ OLED 0.96"(0x3C): SDA=21 SCL=22</text>
  <text x="705" y="218" fill="#fda4af" font-size="12" font-family="sans-serif">├─ 红色告警灯: GPIO25 ─ 330Ω ─ LED</text>
  <text x="705" y="250" fill="#6ee7b7" font-size="12" font-family="sans-serif">├─ 绿色守望灯: GPIO26 ─ 330Ω ─ LED</text>
  <text x="705" y="282" fill="#fcd34d" font-size="12" font-family="sans-serif">├─ 有源蜂鸣器: GPIO27 / GND</text>
  <text x="705" y="314" fill="#7dd3fc" font-size="12" font-family="sans-serif">└─ 实体接警按钮: GPIO14 ↔ GND</text>
  <text x="705" y="362" fill="#94a3b8" font-size="11" font-family="sans-serif">短按接警：本地消音 + 发布 ack_alert=1</text>
  <text x="705" y="384" fill="#94a3b8" font-size="11" font-family="sans-serif">→ 自研后端熄灭大屏红卡并通知手表复位</text>
  <text x="705" y="424" fill="#94a3b8" font-size="11" font-family="sans-serif">长按 3 秒：开启 Station-Setup 热点配网</text>
</svg>"""
    out_path.write_text(svg, encoding="utf-8")
    return out_path


def main() -> int:
    cfg_path = ROOT_DIR / "module_pinouts.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8"))

    summary = []
    for board in cfg["boards"]:
        pads, holes = collect_pads(board)
        segs, vias = route_two_layer(board, pads, holes)
        zip_path = generate_board_gerber(board, pads, holes, segs, vias)
        svg_path = generate_pcb_svg(board, pads, holes, segs, vias)
        summary.append({
            "board": board["id"],
            "pads": len(pads),
            "traceSegments": len(segs),
            "vias": len(vias),
            "gerberZip": str(zip_path.relative_to(REPO_ROOT)),
            "svg": str(svg_path.relative_to(REPO_ROOT)),
        })

    schem_path = generate_system_schematic_svg()
    print(json.dumps({
        "ok": True,
        "boards": summary,
        "schematicSvg": str(schem_path.relative_to(REPO_ROOT)),
    }, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
