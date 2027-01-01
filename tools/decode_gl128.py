#!/usr/bin/env python3
"""Decode a usbspy log of the OpticFilm 8300i (GL128) into one summary per motor/scan start.

Usage: python3 tools/decode_gl128.py captures/8300i_01.log [--regs]
"""
import sys
from capture_analyse import usbspy_raw


def events(raw):
    """(t, kind, a, b): w reg val | r reg val | mem address length | out length data | in length data | ctl"""
    t0 = raw[0]['ts']
    for e in raw:
        t = (e['ts'] - t0) / 1e6
        if e['kind'] == 'bout':
            yield t, 'out', len(e['data']), e['data']
        elif e['kind'] == 'bin':
            yield t, 'in', len(e['data']), e['data']
        elif e['bmr'] == 0x40 and e['wv'] == 0x83:
            for k in range(0, len(e['out']) - 1, 2):
                yield t, 'w', e['out'][k], e['out'][k + 1]
        elif e['bmr'] == 0x40 and e['wv'] == 0x82:
            yield t, 'mem', int.from_bytes(e['out'][:4], 'little'), int.from_bytes(e['out'][4:8], 'little')
        elif e['bmr'] == 0xC0 and e['wv'] & 0xFF == 0x8E and len(e['inp']) == 2 and e['wi'] & 0xFF == 0x22:
            # wValue bit 8 selects the register bank above 0xFF; the second byte is a constant 0x55.
            assert e['inp'][1] == 0x55, 'unexpected register read trailer'
            yield t, 'r', (e['wv'] & 0x100) | e['wi'] >> 8, e['inp'][0]
        else:
            yield t, 'ctl', (e['bmr'], e['wv'], e['wi']), e['out'] or e['inp']


def starts(evs):
    """Split at every write of 0x0F=1. Each segment: registers at the start, then what happened until the next."""
    regs, segs = {}, [dict(t=0.0, regs={}, mem=[], inbytes=0, status=[])]
    for t, kind, a, b in evs:
        if kind == 'w':
            regs[a] = b
            if a == 0x0F and b == 1:
                segs.append(dict(t=t, regs=dict(regs), mem=[], inbytes=0, status=[]))
        elif kind == 'mem':
            segs[-1]['mem'].append((a, b))
        elif kind == 'in':
            segs[-1]['inbytes'] += a
        elif kind == 'r' and a == 0x101 and (not segs[-1]['status'] or segs[-1]['status'][-1][1] != b):
            segs[-1]['status'].append((t, b))
    return segs


def main(path):
    segs = starts(events(usbspy_raw(path)))
    word = lambda r, *a: int.from_bytes(bytes(r.get(x, 0) for x in a), 'big')
    for i, s in enumerate(segs):
        r = s['regs']
        print(f"#{i:02} t={s['t']:7.2f} 01={r.get(1, 0):02x} 02={r.get(2, 0):02x} 03={r.get(3, 0):02x}"
              f" lines={word(r, 0x25, 0x26, 0x27)} dpiset={word(r, 0x2c, 0x2d)} feedl={word(r, 0x3d, 0x3e, 0x3f)}"
              f" in={s['inbytes']} status={' '.join(f'{v:02x}' for _, v in s['status'][:8])}")
    if '--regs' in sys.argv:
        prev = {}
        for i, s in enumerate(segs[1:], 1):
            print(f'#{i:02}', ' '.join(f'{k:02x}={v:02x}' for k, v in sorted(s['regs'].items()) if prev.get(k) != v))
            print('    mem', ' '.join(f'{a:x}:{n}' for a, n in s['mem'][:12]))
            prev = s['regs']


if __name__ == '__main__':
    main(sys.argv[1])
