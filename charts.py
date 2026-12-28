"""Draw the charts of one release from its measured data.

Usage: CHROME=<headless chrome> python3 charts.py <version>
"""

import base64
import json
import os
import statistics
import subprocess
import sys
from pathlib import Path

VERSION = sys.argv[1]
ROOT = Path(__file__).parent / VERSION
COPY = json.loads((ROOT / 'copy.json').read_text())
CHROME = os.environ['CHROME']
OLD, NEW = 'before', 'after'
W, PAD, LABEL, DOTS, PITCH = 880, 32, 104, 266, 19
BIN_MS = 20
RIGHT = W - PAD
THEMES = {
    'light': dict(bg='#ffffff', ink='#0a0a0a', mute='#5c5c5c', line='#dedede', bad='#cf2318'),
    'dark': dict(bg='#0d1117', ink='#fafafa', mute='#a3a9b1', line='#30363d', bad='#ff7b6e'),
}
FONT = "system-ui, -apple-system, 'Segoe UI', Helvetica, Arial, sans-serif"
TITLE, BODY, VALUE, SMALL = 22, 14.5, 16, 13


def load(version, scenario):
    return json.loads((ROOT / 'data' / f'{version}-{scenario}.json').read_text())


class Chart:
    def __init__(self, theme, name, height):
        self.t, self.h, self.out, self.copy = theme, height, [], COPY[name]
        self.text(PAD, 46, self.copy['title'], TITLE, weight=650)
        self.text(PAD, 71, self.copy['subtitle'], BODY, theme['mute'])

    def text(self, x, y, value, size=BODY, fill=None, weight=400, anchor='start'):
        value = str(value).replace('&', '&amp;').replace('<', '&lt;')
        self.out.append(
            f'<text x="{x:.1f}" y="{y:.1f}" font-size="{size}" font-weight="{weight}" '
            f'fill="{fill or self.t["ink"]}" text-anchor="{anchor}">{value}</text>'
        )

    def rect(self, x, y, w, h, fill, r=3):
        self.out.append(f'<rect x="{x:.1f}" y="{y:.1f}" width="{w:.1f}" height="{h:.1f}" rx="{r}" fill="{fill}"/>')

    def line(self, x1, y1, x2, y2, color, width=1.0, dash=''):
        dash = f' stroke-dasharray="{dash}"' if dash else ''
        self.out.append(f'<line x1="{x1:.1f}" y1="{y1:.1f}" x2="{x2:.1f}" y2="{y2:.1f}" stroke="{color}" stroke-width="{width}"{dash}/>')

    def version(self, y, name, is_new):
        self.text(PAD, y + 5, name, BODY, None if is_new else self.t['mute'], 600 if is_new else 500)

    def dot(self, x, y, is_good):
        if is_good:
            self.out.append(f'<circle cx="{x}" cy="{y}" r="6.5" fill="{self.t["ink"]}"/>')
        else:
            self.out.append(f'<circle cx="{x}" cy="{y}" r="5.5" fill="none" stroke="{self.t["bad"]}" stroke-width="2"/>')

    def dots(self, y, name, is_new, total, done):
        """One row: the version, the count, and a dot for each try."""
        self.version(y, name, is_new)
        self.text(LABEL, y + 5.5, f"{done} of {total} {self.copy['count_word']}", VALUE, None if is_new else self.t['bad'], 650)
        for i in range(total):
            self.dot(DOTS + 7 + i * PITCH, y, i < done)

    def key(self, good=212, bad=106):
        """What the dots mean, at the right end of the subtitle line. `good` and `bad` are distances from the right."""
        for word, distance in (('key_good', good), ('key_bad', bad)):
            self.dot(RIGHT - distance, 66, word == 'key_good')
            self.text(RIGHT - distance + 13, 71, self.copy[word], BODY, self.t['mute'])

    def legend(self, x, y, color, value, is_new):
        self.rect(x, y - 10, 11, 11, color)
        self.text(x + 18, y, value, SMALL, None if is_new else self.t['mute'])

    def svg(self):
        return (
            f'<svg xmlns="http://www.w3.org/2000/svg" width="{W}" height="{self.h}" viewBox="0 0 {W} {self.h}" font-family="{FONT}">'
            f'<rect width="{W}" height="{self.h}" fill="{self.t["bg"]}"/>'
            f'<rect x=".5" y=".5" width="{W - 1}" height="{self.h - 1}" rx="10" fill="none" stroke="{self.t["line"]}"/>'
            + ''.join(self.out)
            + '</svg>'
        )


def runs(t):
    c = Chart(t, 'runs', 314)
    retry = {v: [r for case in load(v, 'retry').values() for r in case] for v in (OLD, NEW)}
    hook = {v: load(v, 'earlyTool') for v in (OLD, NEW)}
    for y, label, data in ((114, 'label_retry', retry), (222, 'label_hook', hook)):
        c.text(PAD, y, c.copy[label], BODY, weight=600)
        for i, (version, name) in enumerate(((OLD, '1.16.0'), (NEW, '1.16.1'))):
            done = sum(run['ok'] is True for run in data[version])
            c.dots(y + 27 + i * 28, name, version == NEW, len(data[version]), done)
    c.key()
    return c


def usage(t):
    c = Chart(t, 'usage', 350)
    before, after = load(OLD, 'usage'), load(NEW, 'usage')
    base, height, top = 264, 138, 6600
    step = (RIGHT - PAD) / 6
    c.line(PAD, base, RIGHT, base, t['line'])
    for i, (old, new) in enumerate(zip(before, after)):
        assert new['reported'] == new['used'] and old['reported'] == 0
        x = PAD + (i + 0.5) * step
        h = height * new['reported'] / top
        c.line(x - 42, base, x - 4, base, t['bad'], 2)
        c.text(x - 23, base - 11, old['reported'], BODY, t['bad'], 600, 'middle')
        c.rect(x + 4, base - h, 38, h, t['ink'])
        c.text(x + 23, base - h - 8, f"{new['reported']:,}", BODY, weight=650, anchor='middle')
        c.text(x, base + 22, f"{old['rounds']} round" + ('s' if old['rounds'] > 1 else ''), SMALL, t['mute'], anchor='middle')
    c.legend(PAD, 324, t['bad'], c.copy['legend_old'], False)
    c.legend(PAD + 260, 324, t['ink'], c.copy['legend_new'], True)
    return c


def durations(t, name, rows, room=62):
    """Two bars for the time until something stopped: `(version, seconds, label)` of the old and the new version.

    `room` is the space for the label of the longest bar.
    """
    c = Chart(t, name, 190)
    full = RIGHT - LABEL - room
    longest = rows[0][1]
    for i, (version, seconds, label) in enumerate(rows):
        y, is_new = 114 + i * 40, i == 1
        w = max(full * seconds / longest, 3)
        c.version(y, version, is_new)
        if is_new:
            c.rect(LABEL, y - 14, w, 28, t['ink'], min(3, w / 2))
        else:
            c.out.append(f'<rect x="{LABEL + 1}" y="{y - 13}" width="{w - 2:.1f}" height="26" rx="3" fill="{t["bad"]}" fill-opacity=".12" stroke="{t["bad"]}" stroke-width="2"/>')
            c.text(LABEL + 14, y + 5, c.copy['note_old'], SMALL, t['bad'], 500)
        c.text(LABEL + w + 12, y + 5.5, label, VALUE, None if is_new else t['bad'], 650)
    return c


def cancel(t):
    old, new = (statistics.median(run['goneMs'] for run in load(v, 'abort')) / 1000 for v in (OLD, NEW))
    return durations(t, 'cancel', (('1.16.0', old, f'{old:.1f} s'), ('1.16.1', new, f'{new:.1f} s')))


def limit(t):
    c = Chart(t, 'limit', 400)
    old, new = load(OLD, 'limit')[0], load(NEW, 'limit')[0]
    assert sorted(run['peak'] for run in load(OLD, 'limit'))[2] == old['peak'] == 12
    unit = 9.5

    def x(ms):
        return LABEL + (RIGHT - LABEL) * ms / 2000

    def peaks(timeline):
        """The most slots in use at once in each bin of 20 ms."""
        now, events = 0, list(timeline)
        for start in range(0, 2000, BIN_MS):
            peak = now
            while events and events[0][0] < start + BIN_MS:
                now = events.pop(0)[1]
                peak = max(peak, now)
            yield start, peak

    def lane(base, name, data, is_new, note):
        """The slots in use over time, on the same scale for both versions."""
        color = t['ink'] if is_new else t['bad']
        c.version(base - unit * 2 - 1, name, is_new)
        for start, peak in peaks(data['timeline']):
            if peak:
                c.rect(x(start), base - unit * peak, x(BIN_MS) - x(0) - 1.2, unit * peak, color, 0.8)
        for n in (0, 4, 12) if not is_new else (0, 4):
            c.text(LABEL - 10, base - unit * n + 4.5, n, SMALL, t['mute'], anchor='end')
        c.text(RIGHT, base - unit * 4 - 8, c.copy['limit_line'], SMALL, t['mute'], 400, 'end')
        c.line(LABEL, base + 0.5, RIGHT, base + 0.5, t['line'])
        c.line(LABEL, base - unit * 4, RIGHT, base - unit * 4, t['mute'], 1.4, '5 4')
        c.text(*((LABEL, base - unit * 4 - 12) if is_new else (x(120), base - unit * 12 + 12)), note, BODY, color, 600)

    c.text(PAD, 252 - unit * 12 - 16, c.copy['axis'], SMALL, t['mute'])
    lane(252, '0.1.0', old, False, c.copy['note_old_1'])
    end = x(old['timeline'][-1][0]) + 6
    c.line(end, 252 - unit * 3.2, end, 252, t['bad'], 1.5)
    c.text(end + 10, 252 - 12, c.copy['stall_note'], BODY, t['bad'])
    lane(350, '0.1.1', new, True, c.copy['note_new'])
    for sec in (0, 0.5, 1, 1.5, 2):
        c.text(x(sec * 1000), 374, f'{sec:g} s', SMALL, t['mute'], anchor={0: 'start', 2: 'end'}.get(sec, 'middle'))
    return c


def startup(t):
    c = Chart(t, 'startup', 178)
    before, after = load(OLD, 'startup'), load(NEW, 'startup')
    assert {r['failed'] for r in before} == {11} and {r['failed'] for r in after} == {0}
    c.dots(114, '0.3.0', False, 12, 1)
    c.dots(142, '0.3.1', True, 12, 12)
    c.key()
    return c


def measured(version):
    return json.loads((ROOT / 'data' / f'{version}.json').read_text())


def responses(t):
    c = Chart(t, 'responses', 178)
    for i, (version, name) in enumerate(((OLD, '1.16.1'), (NEW, '1.17.0'))):
        found = measured(version)['poolResponses']
        assert all(run['outcome'] == 'done' and sum(run['used'].values()) == 1 for run in found)
        c.dots(114 + i * 28, name, version == NEW, len(found), sum(len(run['seen']) for run in found))
    c.key(good=206, bad=73)
    return c


def tool(t):
    old, new = (statistics.median(run['ms'] for run in measured(v)['cancelTool']) for v in (OLD, NEW))
    return durations(t, 'tool', (('1.16.1', old / 1000, f'{old / 1000:.1f} s'), ('1.17.0', new / 1000, f'{new:.0f} ms')))


def image(t):
    """What the model gets for a screenshot: the start of the real text, and the picture."""
    c = Chart(t, 'image', 378)
    old, new = measured(OLD)['readImage'], measured(NEW)['readImage']
    assert old['textCharacters'] == 64216 and old['images'] == 0 and new['images'] == 1
    gap, top, height = 24, 126, 200
    width = (RIGHT - PAD - gap) / 2
    right = PAD + width + gap
    c.text(PAD, 114, '1.16.1', BODY, t['mute'], 500)
    c.text(right, 114, '1.17.0', BODY, weight=600)

    text = ''.join(ch if ch.isprintable() else ' ' for ch in old['text'])
    columns, rows = 34, 10
    c.out.append(f'<rect x="{PAD + 1}" y="{top + 1}" width="{width - 2}" height="{height - 2}" rx="6" fill="{t["bad"]}" fill-opacity=".07" stroke="{t["bad"]}" stroke-width="2"/>')
    for row in range(rows):
        line = text[row * columns:(row + 1) * columns].replace('&', '&amp;').replace('<', '&lt;')
        c.out.append(f'<text x="{PAD + 14}" y="{top + 25 + row * 18}" font-size="15" font-family="Menlo, monospace" fill="{t["bad"]}" textLength="{width - 28}" lengthAdjust="spacingAndGlyphs" xml:space="preserve">{line}</text>')

    picture = base64.b64encode((ROOT / 'screenshot.png').read_bytes()).decode()
    # The upper left part of the 2040 px wide screenshot, large enough to read. It ends below the second account.
    seen = 1096
    c.out.append(
        f'<clipPath id="box"><rect x="{right}" y="{top}" width="{width}" height="{height}" rx="7"/></clipPath>'
        f'<g clip-path="url(#box)"><rect x="{right}" y="{top}" width="{width}" height="{height}" fill="#ffffff"/>'
        f'<svg x="{right}" y="{top}" width="{width}" height="{height}" viewBox="20 0 {seen} {seen * height / width:.0f}">'
        f'<image width="2040" height="1156" href="data:image/png;base64,{picture}"/></svg>'
        f'<linearGradient id="fade"><stop offset="0" stop-color="#ffffff" stop-opacity="0"/><stop offset="1" stop-color="#ffffff"/></linearGradient>'
        f'<rect x="{right + width - 90}" y="{top}" width="90" height="{height}" fill="url(#fade)"/></g>'
        f'<rect x="{right + 0.5}" y="{top + 0.5}" width="{width - 1}" height="{height - 1}" rx="6.5" fill="none" stroke="{t["mute"]}"/>'
    )
    c.text(PAD, top + height + 25, c.copy['caption_old'], BODY, t['bad'], 600)
    c.text(right, top + height + 25, c.copy['caption_new'], BODY, weight=600)
    return c


def duration_label(ms):
    for size, unit in ((24 * 3_600_000, 'day'), (3_600_000, 'hour'), (1000, 'second')):
        if round(ms / size, 1) >= 1:
            count = round(ms / size)
            return f'{count} {unit}' + ('' if count == 1 else 's')
    raise ValueError(ms)


def wait(t):
    c = Chart(t, 'wait', 330)
    old, new = measured(OLD), measured(NEW)
    full = RIGHT - LABEL - 84
    longest = max(result['outForMs'] for result in (old['shortQuotaUsedUp'], old['slowDown']))
    for y, label, key in ((114, 'label_quota', 'shortQuotaUsedUp'), (226, 'label_slow', 'slowDown')):
        c.text(PAD, y, c.copy[label], BODY, weight=600)
        for i, (name, result) in enumerate((('0.1.0', old[key]), ('0.2.0', new[key]))):
            middle, is_new = y + 28 + i * 32, i == 1
            w = max(full * result['outForMs'] / longest, 3)
            c.version(middle, name, is_new)
            if is_new:
                c.rect(LABEL, middle - 11, w, 22, t['ink'], min(3, w / 2))
            else:
                c.out.append(f'<rect x="{LABEL + 1}" y="{middle - 10}" width="{w - 2:.1f}" height="20" rx="3" fill="{t["bad"]}" fill-opacity=".12" stroke="{t["bad"]}" stroke-width="2"/>')
            if not is_new:
                c.text(LABEL + 14, middle + 4.5, c.copy[label.replace('label', 'note')], SMALL, t['bad'], 500)
            c.text(LABEL + w + 12, middle + 5.5, duration_label(result['outForMs']), VALUE, None if is_new else t['bad'], 650)
    return c


def picks(t):
    c = Chart(t, 'picks', 314)
    old, new = measured(OLD), measured(NEW)
    for y, label, good in (
        (114, 'label_busy', lambda data: [name == 'free' for name in data['busyAccount']]),
        (222, 'label_child', lambda data: data['childRuns']),
    ):
        c.text(PAD, y, c.copy[label], BODY, weight=600)
        for i, (name, data) in enumerate((('0.1.0', old), ('0.2.0', new))):
            c.dots(y + 27 + i * 28, name, i == 1, len(good(data)), sum(good(data)))
    c.key(*KEY_AT[VERSION])
    return c


def chat(t):
    old, new = (statistics.median(measured(v)['chatWait']) for v in (OLD, NEW))
    c = durations(t, 'chat', (('0.2.0', old / 1000, f'{old / 1000:.1f} s'), ('0.3.0', new / 1000, f'{new:.0f} ms')))
    c.text(LABEL + 66, 159, c.copy['note_new'], SMALL, t['mute'])
    return c


def alerts(t):
    """The events that arrive while a quota fills up, on a line from 0 to 100 %."""
    c = Chart(t, 'alerts', 240)
    left, right = LABEL, RIGHT - 16
    for color, key, distance in ((t['mute'], 'key_old', 262), (t['ink'], 'key_new', 137)):
        c.out.append(f'<circle cx="{RIGHT - distance}" cy="66" r="6.5" fill="{color}"/>')
        c.text(RIGHT - distance + 13, 71, c.copy[key], BODY, t['mute'])

    def x(percent):
        return left + (right - left) * percent / 100

    for i, (version, name) in enumerate(((OLD, '0.2.0'), (NEW, '0.3.0'))):
        y, is_new = 112 + i * 60, i == 1
        c.version(y, name, is_new)
        c.line(x(0), y, x(100), y, t['line'], 4)
        for event in measured(version)['quotaEvents']:
            at, is_chosen = event['usedPercent'], 'threshold' in event
            color = t['ink'] if is_chosen else t['mute']
            c.out.append(f'<circle cx="{x(at):.1f}" cy="{y}" r="6.5" fill="{color}"/>')
            c.text(x(at), y - 14 if is_chosen else y + 25, f'{at}%', BODY, color, 600 if is_chosen else 500, 'middle')
    c.text(x(0), 216, '0%', SMALL, t['mute'])
    c.text(x(50), 216, c.copy['axis'], SMALL, t['mute'], anchor='middle')
    return c


def middle_of(version, scenario, field):
    return statistics.median(run[field] for run in measured(version)[scenario])


def explained(t, name, rows, room):
    """`durations` with a note after the new value that says what changed."""
    c = durations(t, name, rows, room)
    (_, longest, _), (_, value, label) = rows
    bar = max((RIGHT - LABEL - room) * value / longest, 3)
    c.text(LABEL + bar + 12 + len(label) * 8.6 + 12, 159, c.copy['note_new'], SMALL, t['mute'])
    return c


def load_time(t):
    old, new = (middle_of(v, 'import', 'ms') for v in (OLD, NEW))
    return explained(t, 'load', (('1.17.0', old, f'{old:.0f} ms'), ('1.18.0', new, f'{new:.0f} ms')), 74)


def pdf(t):
    old, new = (middle_of(v, 'pdf', 'longestBlockMs') for v in (OLD, NEW))
    return explained(t, 'pdf', (('1.17.0', old, f'{old:.0f} ms'), ('1.18.0', new, f'{new:.0f} ms')), 74)


def queries(t):
    old, new = (middle_of(v, 'accounts', 'queriesPerRun') for v in (OLD, NEW))
    return explained(t, 'queries', (('0.3.0', old, f'{old:.0f} queries'), ('0.3.1', new, f'{new:.0f} queries')), 106)


# Distances of the two words of the dot key from the right margin.
KEY_AT = {'accounts-0.2.0': (326, 255)}

CHARTS = {
    'accounts-0.3.1': (queries,),
    '1.18.0': (load_time, pdf),
    'accounts-0.3.0': (chat, alerts),
    'accounts-0.2.0': (wait, picks),
    '1.16.1': (runs, usage, cancel, limit, startup),
    '1.17.0': (responses, image, tool),
}

if __name__ == '__main__':
    for draw in CHARTS[VERSION]:
        for theme, colors in THEMES.items():
            chart = draw(colors)
            page = ROOT / f'.{draw.__name__}-{theme}.html'
            page.write_text('<meta charset="utf-8"><style>body{margin:0}svg{display:block}</style>' + chart.svg())
            image = ROOT / f'{draw.__name__}-{theme}.png'
            subprocess.run(
                [CHROME, '--disable-gpu', '--hide-scrollbars', '--force-device-scale-factor=2', f'--window-size={W},{chart.h}', f'--screenshot={image}', page.as_uri()],
                capture_output=True, timeout=60, check=True,
            )
            page.unlink()
