#!/usr/bin/env python3
"""Build gl128_plans.js (OpticFilm 8300i) from a usbspy capture of free trial software.

Usage: python3 tools/build_gl128_plans.py captures/8300i_01.log captures/8300i_02.log gl128_plans.js
The first capture gives the startup and the 600 dpi preview (startup, two previews, one scan with infrared); the
second the full-width scans: 3600, 3600, 1800, 7200 and 7200 dpi, each colour then infrared, as its first ten passes.

Plan operations, in the vendor's order:
  ["o", request, value, index, hex]   vendor OUT          ["i", request, value, index, length]  vendor IN, ignored
  ["out", base64]  bulk OUT (motor tables)                ["shade", "dark"|"white"]  calibration table, computed live
  ["read", bytes, tag]  bulk IN: discard|dark|white|image ["wait", "data"|"idle"]   poll status register 0x101
  ["seek", ms]  start the motor, wait for the scanner's interrupt, then the following "o" operations stop it
  ["delay", ms]                                           ["park"]  wait until the head is back home
No image data is stored.
"""
import base64, json, sys
import numpy as np
from capture_analyse import usbspy_raw

STATUS = (0x018E, 0x0122)
SHADE_ADDR = 0x10014000


def is_out(e, value):
    return e['kind'] == 'ctl' and e['bmr'] == 0x40 and e['wv'] == value


def build_pass(ev):
    ops, reads, status, shade_left, last_ts, start_ts, seek_ms = [], [], None, 0, None, 0, 0
    shades, shade_buf, image_done = [], bytearray(), False

    def flush_status():
        nonlocal status
        if status is not None:
            ops.append(['wait', 'idle' if status & 0x40 else 'data'])
            status = None

    for e in ev:
        ts = e['ts']
        if e['kind'] == 'ctl' and e['bmr'] == 0xC0 and (e['wv'], e['wi']) == STATUS:
            status, last_ts = e['inp'][0], ts
            continue
        if e['kind'] == 'bin' and len(e['data']) == 1:      # interrupt endpoint (0x83), not bulk data
            if not image_done:
                status = None                              # a status read while the motor runs must not become a wait
                assert ops[-1][0] == 'o' and ops[-1][4] == '0f01', 'an interrupt must follow a motor start'
                ops.pop()
                seek_ms = round((ts - start_ts) / 1000)
                ops.append(['seek', seek_ms])
            continue
        flush_status()
        if e['kind'] == 'ctl':
            if e['bmr'] == 0x40:
                if last_ts and ops and ops[-1][0] == 'o' and 100_000 < ts - last_ts < 2_000_000:
                    ops.append(['delay', round((ts - last_ts) / 1000)])
                ops.append(['o', e['req'], e['wv'], e['wi'], e['out'].hex()])
                if e['wv'] == 0x83 and e['out'].endswith(b'\x0f\x01'):
                    start_ts = ts
                if e['wv'] == 0x82 and int.from_bytes(e['out'][:4], 'little') == SHADE_ADDR:
                    shade_left = int.from_bytes(e['out'][4:8], 'little')
                    shade_buf = bytearray()
            else:
                ops.append(['i', e['req'], e['wv'], e['wi'], len(e['inp'])])
        elif e['kind'] == 'bout':
            if shade_left:
                shade_buf += e['data'][:shade_left]
                shade_left -= min(shade_left, len(e['data']))
                if not shade_left:
                    ops.append(['shade', 'white' if shades else 'dark'])
                    shades.append(bytes(shade_buf))
            else:
                ops.append(['out', base64.b64encode(e['data']).decode()])
        else:
            # The infrared pass reads the image's last bytes after switching the scan off: they belong to the image.
            if ops[-1][0] != 'read' and not image_done:
                ops.append(['read', 0, None])
                reads.append([ops[-1], bytearray()])
            reads[-1][0][1] += len(e['data'])
            reads[-1][1] += e['data']
            image_done = reads[-1][0][1] > 2_000_000 and len(shades) == 2
        last_ts = ts
    flush_status()
    ops.append(['park'])
    return ops, reads, shades, seek_ms


def calibration(reads, shades):
    """Tag the reads and recover the white target the free trial software used, per channel."""
    assert len(reads) == 8, f'expected 5 setup reads, dark, white, image; got {len(reads)} reads'
    for (op, _), tag in zip(reads, ['discard'] * 5 + ['dark', 'white', 'image']):
        op[2] = tag
    pixels = reads[5][0][1] // (128 * 6)
    mean = lambda data: np.frombuffer(bytes(data), '<u2').reshape(128, pixels * 3).mean(0)
    white = mean(reads[6][1])
    table = b''.join(shades[1][i:i + 504] for i in range(0, len(shades[1]), 512))
    gain = np.frombuffer(table[:pixels * 12], '<u2')[1::2]
    product = gain * white / 8192
    target = [int(round(float(np.median(product[c::3])))) for c in range(3)]
    for c in range(3):
        spread = np.std(product[c::3]) / target[c]
        assert spread < 0.01, f'channel {c}: recorded gains do not follow target/white (spread {spread:.3f})'
    return pixels, target


def blocks_of(raw):
    return [i for i, e in enumerate(raw) if is_out(e, 0x83) and e["out"].startswith(bytes([1, 0x22, 2, 0x78, 4, 2]))]


def build_plan(raw, name, dpi, pixels_wanted):
    ops, reads, shades, seek_ms = build_pass(raw)
    assert len(shades) == 2 and seek_ms, f'{name}: calibration tables or the motor interrupt are missing'
    pixels, target = calibration(reads, shades)
    assert pixels == pixels_wanted, f'{name}: {pixels} pixels, expected {pixels_wanted}: the passes are not in the expected order'
    size = reads[-1][0][1]
    assert size % (pixels * 6) == 0, f'{name}: image size is not a whole number of lines'
    print(f'{name}: {pixels} x {size // (pixels * 6)}, {len(ops)} ops, motor signal after {seek_ms} ms, white target {target}')
    return dict(dpi=dpi, pixels=pixels, lines=size // (pixels * 6), bytes=size,
                target=target, tableBytes=len(shades[1]), seekMs=seek_ms, ops=ops)


def main(log, full_log, out):
    raw = usbspy_raw(log)
    blocks = blocks_of(raw)
    assert len(blocks) == 4, f'expected 4 register blocks (preview, preview, colour, infrared), got {len(blocks)}'
    boot = build_pass(raw[:blocks[0]])[0][:-1]          # no park: nothing has moved
    assert not any(o[0] in ('seek', 'shade') for o in boot)
    for op in boot:
        if op[0] == 'read':
            op[2] = 'discard'
    plans = {'boot': boot, 'preview': build_plan(raw[blocks[1]:blocks[2]], 'preview', 600, 864)}
    del raw
    raw = usbspy_raw(full_log)
    blocks = blocks_of(raw)
    for first, dpi, pixels in ((0, 3600, 5184), (4, 1800, 2592), (8, 7200, 10368)):
        for k, kind in enumerate(('colour', 'infrared')):
            i = first + k
            plans[f'{kind}{dpi}'] = build_plan(raw[blocks[i]:blocks[i + 1]], f'{kind}{dpi}', dpi, pixels)
    with open(out, 'w') as f:
        f.write('// Generated by tools/build_gl128_plans.py from a usbspy capture; register writes and motor tables only, no image data.\n')
        f.write('globalThis.GL128_PLANS=' + json.dumps({'8300i': plans}, separators=(',', ':')) + ';\n')


if __name__ == '__main__':
    main(*sys.argv[1:4])
