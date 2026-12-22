"""Build local PolarStar release assets without uploading them."""

from hashlib import sha256
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

from package_polarstar_env import ROOT, package


def main():
    version = (ROOT / "VERSION").read_text().strip()
    output = ROOT / "build"
    output.mkdir(exist_ok=True)
    with TemporaryDirectory() as directory:
        work = Path(directory)
        # Keep setuptools metadata and intermediate build files out of the checkout.
        sdk = work / "sdk"
        (sdk / "polar").mkdir(parents=True)
        for name in ("pyproject.toml", "README.md"):
            shutil.copyfile(ROOT / "python" / name, sdk / name)
        shutil.copyfile(ROOT / "LICENSE", sdk / "LICENSE")
        for source in (ROOT / "python" / "polar").glob("*.py"):
            shutil.copyfile(source, sdk / "polar" / source.name)
        subprocess.run([sys.executable, "-m", "pip", "wheel", "--no-deps",
                        "--wheel-dir", str(work), str(sdk)], check=True)
        wheel = work / f"polar_sdk-{version}-py3-none-any.whl"
        if not wheel.is_file():
            sys.exit(f"Expected {wheel.name}. Check VERSION and python/pyproject.toml.")
        installed = subprocess.check_output([
            sys.executable, "-I", "-S", "-c",
            "import sys; sys.path.insert(0, sys.argv[1]); "
            "from polar import Polar, PolarError, PolarTimeout, __version__; print(__version__)",
            str(wheel),
        ], text=True).strip()
        if installed != version:
            sys.exit("Version mismatch between VERSION and python/polar/__init__.py")
        skill = work / "polarstar-env.zip"
        package(skill)
        with ZipFile(wheel) as dist, ZipFile(skill) as bundle:
            for source in (sdk / "polar").glob("*.py"):
                name = "polar/" + source.name
                if dist.read(name) != bundle.read("polarstar-env/scripts/" + name):
                    sys.exit(f"SDK and skill differ at {name}")

        checksums = work / "polar-SHA256SUMS"
        checksums.write_text("".join(f"{sha256(p.read_bytes()).hexdigest()}  {p.name}\n"
                                     for p in (wheel, skill)), encoding="utf-8")
        for asset in (wheel, skill, checksums):
            shutil.copyfile(asset, output / asset.name)
            print(output / asset.name)


if __name__ == "__main__":
    main()
