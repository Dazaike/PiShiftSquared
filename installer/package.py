"""Packs a release build into dist/: the zip, ready for build-setup.ps1. Run after `cargo build --profile release-thin`."""

import glob
import json
import os
import shutil

root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
release = os.path.join(root, "app", "target", "release-thin")
dist = os.path.join(root, "dist")
out = os.path.join(dist, "PiShiftSquared")
with open(os.path.join(root, "package.json"), encoding="utf-8") as manifest:
    version = json.load(manifest)["version"]

shutil.rmtree(dist, ignore_errors=True)
os.makedirs(os.path.join(out, "webchat"))

with open(os.path.join(release, "PiShiftSquared.exe"), "rb") as built:
    exe = built.read()
# The build's translation folder is a path in the exe, unused because i18n/ sits beside it: the
# builder's user name is overwritten with the same number of bytes.
user = os.environ["USERNAME"]
old = f"Users\\{user}\\".encode()
new = f"Users\\{'build'[: len(user)].ljust(len(user), '_')}\\".encode()
assert len(old) == len(new)
with open(os.path.join(out, "PiShiftSquared.exe"), "wb") as packed:
    packed.write(exe.replace(old, new))

shutil.copytree(os.path.join(release, "i18n"), os.path.join(out, "i18n"))
for path in glob.glob(os.path.join(root, "webchat", "*")):
    if os.path.isfile(path) and not path.endswith(".test.ts"):
        shutil.copy(path, os.path.join(out, "webchat"))
shutil.copytree(os.path.join(root, "src"), os.path.join(out, "src"))
for name in ["package.json", "tsconfig.json", "PiShiftSquared.cmd", "README.md", "LICENSE", "CHANGELOG.md"]:
    shutil.copy(os.path.join(root, name), out)
shutil.copy(os.path.join(root, "app", "THIRD_PARTY_NOTICES.md"), out)

print(shutil.make_archive(os.path.join(dist, f"PiShiftSquared-{version}-windows-x64"), "zip", dist, "PiShiftSquared"))
