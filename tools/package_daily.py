"""Recreate the pinned ER6 daily update on a workstation (Python 3 + Git)."""
import argparse
import hashlib
from pathlib import Path
import shutil
import subprocess
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path, help="new zip file (never overwritten)")
    output = parser.parse_args().output.resolve()
    sources = {name: ROOT / "er6/linuxplay" / name for name in (
        "host_er6.js", "hotspot-full-er6.sh", "daily-er6.js",
        "linux-platform-er6.pl", "am-keysync.sh", "opus_helper", "aec_helper",
    )}
    sources["linuxplay-daily.service"] = ROOT / "er6/systemd/linuxplay-daily.service"
    sources["install-daily-er6.sh"] = ROOT / "er6/packaging/install-daily-er6.sh"
    sources["使用说明.md"] = ROOT / "docs/发布与恢复.md"

    with tempfile.TemporaryDirectory() as tmp:
        work = Path(tmp)
        shutil.copytree(ROOT / "upstream/linuxplay/build", work / "build")
        patch = ROOT / "patches/linuxplay-er6.patch"
        subprocess.run(["git", "apply", str(patch)], cwd=work, check=True)
        engine = work / "build/engine"
        records = (ROOT / "checksums/engine-er6.sha256").read_text().splitlines()
        for record in records:
            expected, name = record.split("  ", 1)
            if hashlib.sha256((work / name).read_bytes()).hexdigest() != expected:
                raise ValueError(f"engine differs from the pinned build: {name}")
        for name in ("media.js", "run.js", "videoFrameGate.js", "protocol/cpStack.js"):
            sources["engine/" + Path(name).name] = engine / name
        # Stable metadata: two rebuilds with the same toolchain are comparable.
        with zipfile.ZipFile(output, "x") as archive:
            for name, source in sorted(sources.items()):
                entry = zipfile.ZipInfo(name, (2026, 12, 19, 21, 0, 0))
                entry.create_system = 3
                executable = name.endswith((".sh", ".pl")) or name in ("opus_helper", "aec_helper")
                entry.external_attr = (0o100755 if executable else 0o100644) << 16
                archive.writestr(entry, source.read_bytes(), zipfile.ZIP_DEFLATED)


if __name__ == "__main__":
    main()
