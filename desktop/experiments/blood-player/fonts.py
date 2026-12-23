"""Produce static CoreText faces from the exact variable fonts shipped by Aurral."""
import sys
from pathlib import Path
from shutil import copyfile

from fontTools.ttLib import TTFont
from fontTools.varLib.instancer import instantiateVariableFont

source = Path(__file__).resolve().parents[3] / "frontend/node_modules/@fontsource-variable"
out = Path(sys.argv[1])
out.mkdir(exist_ok=True, parents=True)
for slot, weight in enumerate([400, 500, 600, 700, 800, 900], 16):
    family = "archivo" if slot >= 20 else "plus-jakarta-sans"
    path = source / family
    font = TTFont(path / "files" / f"{family}-latin-wght-normal.woff2")
    instantiateVariableFont(font, {"wght": weight}, inplace=True)
    font.flavor = None
    font.save(out / f"{slot}.ttf")
    copyfile(path / "LICENSE", out / f"{family}.txt")
