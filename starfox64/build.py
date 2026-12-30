#!/usr/bin/env python3
"""Build the browser port from a local US v1.1 ROM or ZIP."""

import argparse
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import zipfile

ROOT = Path(__file__).resolve().parents[1]
WEB = ROOT / "web"
BUILD = ROOT / "build" / "web"
GENERATED = BUILD / "generated"
TOOLS = ROOT / "build" / "web-tools"
RUNTIME = ROOT / "lib" / "N64ModernRuntime"
DIST = ROOT / "dist"
RENDERER_COMMIT = "1bb89195e00fdbe542a414a5caf132132913e01b"
ROM_SHA1 = "09f0d105f476b00efa5303a3ebc42e60a7753b7a"


def run(*args, **options):
    subprocess.run(args, cwd=ROOT, check=True, **options)


def read_rom(path):
    if path.suffix.lower() == ".zip":
        with zipfile.ZipFile(path) as archive:
            entries = [
                entry for entry in archive.infolist()
                if Path(entry.filename).suffix.lower() == ".z64" and entry.file_size == 0xC00000
            ]
            if len(entries) != 1:
                raise SystemExit("The ZIP must contain one 12 MiB .z64 ROM.")
            data = archive.read(entries[0])
    elif path.stat().st_size == 0xC00000:
        data = path.read_bytes()
    else:
        raise SystemExit("Expected a 12 MiB .z64 ROM or a ZIP containing it.")
    if hashlib.sha1(data).hexdigest() != ROM_SHA1:
        raise SystemExit("Expected a clean Star Fox 64 (USA) Rev 1 .z64 ROM.")
    return data


def recompile(rom, jobs):
    local = BUILD / "local" / "build-input.z64"
    local.parent.mkdir(parents=True, exist_ok=True)
    local.write_bytes(rom)
    GENERATED.mkdir(parents=True, exist_ok=True)
    symbols = GENERATED / "Starfox64RecompSyms"
    if not symbols.exists():
        symbols.symlink_to(ROOT / symbols.name, target_is_directory=True)

    run("cmake", "-S", RUNTIME / "N64Recomp", "-B", TOOLS, "-G", "Ninja",
        "-DCMAKE_BUILD_TYPE=Release")
    run("cmake", "--build", TOOLS, "--target", "N64RecompCLI", "RSPRecomp", "-j", str(jobs))
    decompressor = TOOLS / "decompress"
    run("clang++", "-std=c++20", "-O2", "-I", ROOT / "include", WEB / "decompress.cpp",
        ROOT / "src/game/rom_decompression.cpp", "-o", decompressor)
    run(decompressor, local, GENERATED / "starfox64.us.rev1.uncompressed.z64")

    config = (ROOT / "us.rev1.toml").read_text() + "\n" + (WEB / "hooks.toml").read_text()
    (GENERATED / "us.rev1.toml").write_text(config)
    shutil.copyfile(ROOT / "aspMain.us.rev1.toml", GENERATED / "aspMain.us.rev1.toml")
    run(TOOLS / "N64Recomp", GENERATED / "us.rev1.toml")
    run(TOOLS / "RSPRecomp", GENERATED / "aspMain.us.rev1.toml")

    # Reuse the desktop project's fixes for stock audio bugs. These three
    # functions use zero-initialized patch RAM, with no initialized patch data.
    patches = ROOT / "patches"
    sdk = ROOT / "lib" / "sf64decomp"
    elf = GENERATED / "patches" / "patches.elf"
    elf.parent.mkdir(exist_ok=True)
    obj = elf.with_suffix(".o")
    run("clang", "-target", "mips", "-mips2", "-mabi=32", "-O2", "-G0", "-mno-abicalls",
        "-mno-odd-spreg", "-mno-check-zero-division", "-fomit-frame-pointer",
        "-ffast-math", "-fno-unsafe-math-optimizations", "-fno-builtin-memset", "-nostdinc",
        "-Wno-incompatible-library-redeclaration", "-DF3DEX_GBI", "-D_LANGUAGE_C", "-DMIPS",
        "-I", patches, "-I", sdk / "include", "-I", sdk / "include/libultra",
        "-I", ROOT / "lib/rt64/include",
        "-c", patches / "audio_ub_fix.c", "-o", obj)
    run("ld.lld", "-nostdlib", "-T", patches / "patches.ld", "-T", patches / "syms.ld",
        "--unresolved-symbols=ignore-all", "--emit-relocs", "-o", elf, obj)
    shutil.copyfile(ROOT / "patches.toml", GENERATED / "patches.toml")
    run(TOOLS / "N64Recomp", GENERATED / "patches.toml")


def bundle_graphics():
    renderer = BUILD / "n64js"
    if not (renderer / ".git").exists():
        run("git", "init", renderer)
        run("git", "-C", renderer, "remote", "add", "origin", "https://github.com/hulkholden/n64js.git")
    if not (renderer / "LICENSE").exists():
        run("git", "-C", renderer, "fetch", "--depth=1", "origin", RENDERER_COMMIT)
        run("git", "-C", renderer, "checkout", "--detach", "FETCH_HEAD")
    revision = subprocess.check_output(("git", "-C", renderer, "rev-parse", "HEAD"), text=True).strip()
    if revision != RENDERER_COMMIT:
        raise SystemExit(f"Unexpected renderer revision in {renderer}.")

    # The options panel belongs to the upstream emulator UI. The port uses the renderer defaults.
    options = renderer / "src/hle/graphics/graphics_options.js"
    text = options.read_text()
    text = text.split("\naddOptionsFolder(", 1)[0]
    options.write_text(text.replace("import { addOptionsFolder } from '../../debug/dbg_ui.js';\n", ""))

    run("npx", "--yes", "--cache", BUILD / "npm-cache", "esbuild@0.28.2",
        WEB / "graphics.js", "--bundle", "--format=esm", "--loader:.glsl=text",
        f"--alias:n64js={renderer / 'src/hle'}", f"--outfile={BUILD / 'graphics.js'}")
    return renderer / "LICENSE"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rom", type=Path)
    parser.add_argument("-j", "--jobs", type=int, default=min(12, os.cpu_count() or 1))
    args = parser.parse_args()
    rom = read_rom(args.rom)
    recompile(rom, args.jobs)

    wasm = BUILD / "wasm"
    env = os.environ | {"EM_CACHE": os.environ.get("EM_CACHE", str(ROOT / "build" / "em-cache"))}
    run("emcmake", "cmake", "-S", ROOT, "-B", wasm, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release", env=env)
    run("cmake", "--build", wasm, "--target", "sf64-web", "-j", str(args.jobs), env=env)
    license_path = bundle_graphics()

    DIST.mkdir(exist_ok=True)
    for name in ("index.html", "browser.js", "_headers"):
        shutil.copyfile(WEB / name, DIST / name)
    shutil.copyfile(BUILD / "graphics.js", DIST / "graphics.js")
    shutil.copyfile(license_path, DIST / "n64js-LICENSE")
    for name in ("sf64-web.mjs", "sf64-web.wasm"):
        shutil.copyfile(wasm / name, DIST / name)
    shutil.copyfile(ROOT / "COPYING", DIST / "COPYING")
    print(f"Built {DIST}")


if __name__ == "__main__":
    main()
