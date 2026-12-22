"""Pin every scenario to world hash argv[1] and zip world + scenarios into upload/package.zip."""
import pathlib, re, sys, zipfile
h = sys.argv[1]
assert re.fullmatch(r"sha256:[0-9a-f]{64}", h)
with zipfile.ZipFile("upload/package.zip", "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    z.write("world.yaml", "world.yaml")
    for d in sorted(p for p in pathlib.Path("scenarios").iterdir() if p.is_dir()):
        f = d / "scenario.yaml"
        t, n = re.subn(rb'world_hash: "sha256:[0-9a-f]{64}"', f'world_hash: "{h}"'.encode(), f.read_bytes())
        assert n == 1, d
        f.write_bytes(t)
        for name in ("scenario.yaml", "sealed.yaml", "rubric.yaml"):
            z.write(d / name, f"scenarios/{d.name}/{name}")
        print(d.name, "pinned")
