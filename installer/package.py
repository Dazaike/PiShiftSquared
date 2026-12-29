"""Packs a release build into dist/: on Windows the zip, ready for build-setup.ps1; on Linux a .tar.gz. Run after
`cargo build --profile release-thin` and, for the web app paired phones open,
`pwsh app/scripts/web.ps1 -NoServe -Out "$PWD/webchat/ui-dist"` from the repo root."""

import glob
import json
import os
import shutil
import sys

windows = sys.platform == "win32"
exe = "PiShiftSquared.exe" if windows else "PiShiftSquared"
launcher = "PiShiftSquared.cmd" if windows else "PiShiftSquared.sh"

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
release = os.path.join(root, "app", "target", "release-thin")
dist = os.path.join(root, "dist")
out = os.path.join(dist, "PiShiftSquared")
with open(os.path.join(root, "package.json"), encoding="utf-8") as manifest:
    version = json.load(manifest)["version"]
web = os.path.join(root, "webchat", "ui-dist")
if not os.path.isfile(os.path.join(web, "index.html")):
    raise SystemExit("webchat/ui-dist is missing: build the web app first (see the top of this file).")

shutil.rmtree(dist, ignore_errors=True)
os.makedirs(os.path.join(out, "webchat"))

# Build paths end up in the binaries (the exe's translation folder, unused because i18n/ sits beside
# it; panic locations in the web app's modules): the builder's user name is overwritten with the same
# number of bytes. Linux builds are made by CI, whose paths name nobody, and copying keeps the exe runnable.
if windows:
    user = os.environ["USERNAME"]
    old = f"Users\\{user}\\".encode()
    new = f"Users\\{'build'[: len(user)].ljust(len(user), '_')}\\".encode()
    assert len(old) == len(new)


def pack(source, target):
    if not windows:
        shutil.copy(source, target)
        return
    with open(source, "rb") as built, open(target, "wb") as packed:
        packed.write(built.read().replace(old, new))


pack(os.path.join(release, exe), os.path.join(out, exe))

shutil.copytree(os.path.join(release, "i18n"), os.path.join(out, "i18n"))
for path in glob.glob(os.path.join(root, "webchat", "*")):
    if os.path.isfile(path) and not path.endswith(".test.ts"):
        shutil.copy(path, os.path.join(out, "webchat"))
shutil.copytree(os.path.join(root, "webchat", "skills"), os.path.join(out, "webchat", "skills"))
# The bridge gzips as it serves, and a phone on plain HTTP never asks for Brotli.
shutil.copytree(web, os.path.join(out, "webchat", "ui-dist"), copy_function=pack, ignore=shutil.ignore_patterns("*.br"))
shutil.copytree(os.path.join(root, "src"), os.path.join(out, "src"))
for name in ["package.json", "tsconfig.json", launcher, "README.md", "LICENSE", "CHANGELOG.md"]:
    shutil.copy(os.path.join(root, name), out)
shutil.copy(os.path.join(root, "app", "THIRD_PARTY_NOTICES.md"), out)
if not windows:
    os.chmod(os.path.join(out, launcher), 0o755)

system, kind = ("windows", "zip") if windows else ("linux", "gztar")
print(shutil.make_archive(os.path.join(dist, f"PiShiftSquared-{version}-{system}-x64"), kind, dist, "PiShiftSquared"))
