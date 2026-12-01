"""Rasterize locally installed Lucide geometry for WeChat, retaining its ISC license."""
import html
import json
import subprocess
from pathlib import Path

import fitz

ROOT = Path(__file__).resolve().parents[2]
SOURCE = Path(r'E:\AI_Tools\Codex\data\starphoto-cloudsea-ui-20261126\source\node_modules\lucide-react')
DEST = ROOT / 'miniprogram' / 'src' / 'components' / 'icons' / 'outline'
NAMES = ('circle-user-round', 'battery', 'chart-no-axes-combined', 'rotate-ccw-clock', 'cloud',
         'map-pinned', 'info', 'zap', 'map', 'circle-dollar-sign', 'route', 'settings',
         'shield-check', 'gauge', 'chart-no-axes-column', 'refresh-cw', 'car-front',
         'clock-3', 'navigation', 'plug-zap', 'battery-charging', 'badge-dollar-sign')
COLORS = {'light': '#23655f', 'dark': '#a6d9d0'}
TABS = {'vehicle': 'gauge', 'route': 'route', 'energy': 'zap', 'analysis': 'chart-no-axes-column'}


def rasterize(shapes, color, target):
    parts = []
    for tag, attrs in shapes:
        if tag not in {'path', 'circle', 'line', 'polyline', 'rect', 'polygon', 'ellipse'}:
            raise ValueError(f'unsupported shape {tag}')
        attributes = ' '.join(f'{k}="{html.escape(str(v), quote=True)}"' for k, v in attrs.items() if k != 'key')
        parts.append(f'<{tag} {attributes}/>')
    svg = (f'<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" '
           f'fill="none" stroke="{color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">'
           + ''.join(parts) + '</svg>')
    document = fitz.open(stream=svg.encode(), filetype='svg')
    pdf = fitz.open(stream=document.convert_to_pdf(), filetype='pdf')
    pdf[0].get_pixmap(matrix=fitz.Matrix(4, 4), alpha=True).save(str(target))
    pdf.close()
    document.close()


def main():
    icon_root = SOURCE / 'dist' / 'esm' / 'icons'
    modules = [icon_root / f'{name}.mjs' for name in NAMES]
    if not (SOURCE / 'LICENSE').is_file() or not all(path.is_file() for path in modules):
        raise SystemExit('Lucide source or license missing')
    program = """const icons = await Promise.all(process.argv.slice(1).map(p => import(p))); console.log(JSON.stringify(icons.map(i => i.__iconNode)));"""
    nodes = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', program, *[p.as_uri() for p in modules]], text=True))
    for theme, color in COLORS.items():
        target = DEST / theme
        target.mkdir(parents=True, exist_ok=True)
        for name, shapes in zip(NAMES, nodes, strict=True):
            rasterize(shapes, color, target / f'{name}.png')
    by_name = dict(zip(NAMES, nodes, strict=True))
    tabs = ROOT / 'miniprogram' / 'src' / 'assets' / 'tabs'
    for tab, icon in TABS.items():
        for suffix, color in [('', '#6e6e73'), ('-selected', '#147d80')]:
            rasterize(by_name[icon], color, tabs / f'{tab}{suffix}.png')
    (DEST / 'LICENSE').write_bytes((SOURCE / 'LICENSE').read_bytes())


if __name__ == '__main__':
    main()
